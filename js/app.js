import {
  getSpaceData,
  saveSpaceData,
  createEmptySpace,
  saveLocalMedia,
  getLocalMedia,
  deleteLocalMedia,
  getAllSettings,
  setSetting,
  compressImage,
  generateId
} from './db.js';
import { DriveSyncClient, APPS_SCRIPT_CODE } from './driveSync.js';

/* ==========================================================================
   CONSTANTES Y ESTADO GLOBAL
   ========================================================================== */
const ITEM_STATUSES = [
  { id: 'pendiente', label: 'PENDIENTE' },
  { id: 'diseno', label: 'EN DISEÑO' },
  { id: 'produccion', label: 'EN PRODUCCIÓN' },
  { id: 'listo', label: 'LISTO' },
  { id: 'entregado', label: 'ENTREGADO' }
];

const QUOTE_STATUSES = [
  { id: 'borrador', label: 'BORRADOR' },
  { id: 'enviada', label: 'ENVIADA' },
  { id: 'aprobada', label: 'APROBADA' },
  { id: 'rechazada', label: 'RECHAZADA' }
];

const STOCK_CATEGORIES = ['Prendas', 'Otros', 'Insumos', 'Valor agregado'];
const VALID_TABS = ['orders', 'quotes', 'finances', 'stock', 'settings'];

const SPACE_META = {
  totem: {
    name: 'TOTEM',
    subTitle: 'DROPS / PIEZAS',
    subDesc: 'COLECCIONES PROPIAS',
    ribbon: 'STACK YOUR STORY /// MODO TOTEM',
    orderPrefix: 'TTM',
    quotePrefix: 'COT-TTM'
  },
  ot: {
    name: 'OT TALLER',
    subTitle: 'TALLER PERSONALIZADO',
    subDesc: 'DTF · SUBLIMACIÓN',
    ribbon: 'TU DISEÑO. NUESTRA PRENSA. /// MODO OT',
    orderPrefix: 'OT',
    quotePrefix: 'COT-OT'
  }
};

const drive = new DriveSyncClient();

const state = {
  space: localStorage.getItem('totem_active_space') === 'ot' ? 'ot' : 'totem',
  tab: 'orders', // 'orders' | 'quotes' | 'finances' | 'stock' | 'settings'
  selectedOrderId: null,
  orderSearch: '',
  orderFilter: 'all',
  quoteSearch: '',
  financeSearch: '',
  financeFilter: 'all', // 'all' | 'ingreso' | 'pago' | 'USD' | 'VES'
  financeScope: 'current', // 'current' | 'combined'
  stockSearch: '',
  stockCategory: 'all', // 'all' | 'Prendas' | 'Otros' | 'Insumos' | 'Valor agregado'
  syncState: 'local', // 'local' | 'syncing' | 'synced' | 'error'
  settings: {},
  data: {
    totem: createEmptySpace('totem'),
    ot: createEmptySpace('ot')
  },
  // Draft buffers for active modals
  itemDraftImages: [], // [{ id, localId, fileId, thumbUrl, viewUrl, filename, previewUrl }]
  itemDraftLinks: [],
  quoteDraftLines: [],
  pendingDelete: null
};

const mediaUrlCache = new Map();

/* ==========================================================================
   UTILIDADES
   ========================================================================== */
function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatMoney(amount, currency = '$') {
  const num = Number(amount) || 0;
  return `${currency}${num.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatDateShort(iso) {
  if (!iso) return 'Sin fecha';
  try {
    const d = iso.length === 10 ? new Date(iso + 'T12:00:00') : new Date(iso);
    return d.toLocaleDateString('es-VE', { day: '2-digit', month: 'short', year: 'numeric' });
  } catch {
    return iso;
  }
}

function getOrderOverallStatus(order) {
  const items = order.items || [];
  if (!items.length) return 'pendiente';
  if (items.every((i) => i.status === 'entregado')) return 'entregado';
  if (items.every((i) => i.status === 'listo' || i.status === 'entregado')) return 'listo';
  if (items.some((i) => i.status === 'produccion' || i.status === 'listo' || i.status === 'entregado')) return 'produccion';
  if (items.some((i) => i.status === 'diseno')) return 'diseno';
  return 'pendiente';
}

function getOrderStats(order) {
  const items = order.items || [];
  const totalArticles = items.length;
  const totalPieces = items.reduce((sum, i) => sum + (Number(i.qty) || 0), 0);
  const readyArticles = items.filter((i) => i.status === 'listo' || i.status === 'entregado').length;
  const totalAmount = items.reduce((sum, i) => sum + (Number(i.qty) || 0) * (Number(i.price) || 0), 0);
  const progress = totalArticles ? Math.round((readyArticles / totalArticles) * 100) : 0;
  return { totalArticles, totalPieces, readyArticles, totalAmount, progress };
}

function getQuoteTotals(quote) {
  const lines = quote.lines || [];
  const subtotal = lines.reduce((sum, l) => sum + (Number(l.qty) || 0) * (Number(l.price) || 0), 0);
  const discountPct = Math.min(100, Math.max(0, Number(quote.discount) || 0));
  const discountVal = subtotal * (discountPct / 100);
  const extra = Number(quote.extra) || 0;
  const total = Math.max(0, subtotal - discountVal + extra);
  return { subtotal, discountPct, discountVal, extra, total };
}

function statusLabel(id, list = ITEM_STATUSES) {
  const found = list.find((s) => s.id === id);
  return found ? found.label : String(id || '').toUpperCase();
}

function currentSpaceData() {
  return state.data[state.space];
}

/* ==========================================================================
   TOAST NOTIFICATIONS (POPOVER="MANUAL" + ACCESSIBLE LIVE REGION)
   ========================================================================== */
function showToast(message, durationMs = 3600) {
  const region = document.getElementById('toastRegion');
  const live = document.getElementById('srLiveRegion');
  if (live) live.textContent = message;
  if (typeof document.ariaNotify === 'function') {
    try { document.ariaNotify(message); } catch {}
  }

  const toast = document.createElement('div');
  toast.className = 'toast-item';
  toast.setAttribute('popover', 'manual');
  toast.innerHTML = `
    <span>${esc(message)}</span>
    <button type="button" class="toast-close" aria-label="Cerrar notificación">✕</button>
  `;
  region.appendChild(toast);

  const dismiss = () => {
    try {
      if (typeof toast.hidePopover === 'function') toast.hidePopover();
    } catch {}
    toast.remove();
  };

  toast.querySelector('.toast-close').addEventListener('click', dismiss);

  try {
    if (typeof toast.showPopover === 'function') toast.showPopover();
  } catch {}

  if (durationMs > 0) {
    setTimeout(() => {
      if (toast.isConnected && !toast.contains(document.activeElement)) {
        dismiss();
      }
    }, durationMs);
  }
}

/* ==========================================================================
   TEMA OSCURO / CLARO / SISTEMA (MODERN WEB GUIDANCE)
   ========================================================================== */
function getStoredTheme() {
  try {
    return localStorage.getItem('color-scheme'); // 'dark' | 'light' | null (system)
  } catch {
    return 'dark';
  }
}

function applyTheme(mode) {
  const meta = document.querySelector('meta[name="color-scheme"]');
  const themeColorMeta = document.querySelector('meta[name="theme-color"]');
  if (mode === 'dark' || mode === 'light') {
    meta.content = mode;
    try { localStorage.setItem('color-scheme', mode); } catch {}
  } else {
    meta.content = 'light dark';
    try { localStorage.removeItem('color-scheme'); } catch {}
  }
  const isDark = mode === 'dark' || (!mode && window.matchMedia('(prefers-color-scheme: dark)').matches);
  if (themeColorMeta) themeColorMeta.content = isDark ? '#131211' : '#ECE6DA';
  if (state.tab === 'settings') renderMain();
}

function toggleQuickTheme() {
  const meta = document.querySelector('meta[name="color-scheme"]');
  const sysDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const currentDark = meta?.content === 'dark' || (meta?.content !== 'light' && sysDark);
  const target = currentDark ? 'light' : 'dark';
  applyTheme(target);
  showToast(target === 'dark' ? 'Modo Oscuro (Asfalto) activado.' : 'Modo Claro (Hueso) activado.');
}

window.addEventListener('storage', (e) => {
  if (e.key === 'color-scheme') {
    applyTheme(e.newValue);
  }
});

/* ==========================================================================
   PERSISTENCIA Y SINCRONIZACIÓN CON GOOGLE DRIVE
   ========================================================================== */
function updateSyncIndicator(newState, labelOverride = null) {
  state.syncState = newState;
  const btn = document.getElementById('headerSyncBtn');
  const label = document.getElementById('headerSyncLabel');
  if (!btn || !label) return;
  btn.dataset.state = newState;
  if (labelOverride) {
    label.textContent = labelOverride;
    return;
  }
  const labels = {
    local: 'SOLO LOCAL',
    syncing: 'SINCRONIZANDO...',
    synced: 'DRIVE OK',
    error: 'ERROR DRIVE'
  };
  label.textContent = labels[newState] || 'SOLO LOCAL';
}

async function persistCurrentSpace(pushToCloud = true) {
  const spaceId = state.space;
  state.data[spaceId] = await saveSpaceData(spaceId, state.data[spaceId]);
  updateHeaderCounts();
  if (pushToCloud && drive.isConfigured()) {
    pushSpaceToDrive(spaceId);
  }
}

async function pushSpaceToDrive(spaceId) {
  if (!drive.isConfigured()) return;
  updateSyncIndicator('syncing');
  try {
    // Upload any local-only images first before pushing JSON
    await uploadPendingImagesForSpace(spaceId);
    await drive.pushSpace(spaceId, state.data[spaceId]);
    const now = new Date().toISOString();
    state.settings.lastSync = now;
    await setSetting('lastSync', now);
    updateSyncIndicator('synced');
  } catch (err) {
    console.error('Drive push error:', err);
    updateSyncIndicator('error');
    showToast(`No se pudo subir a Drive: ${err.message}`);
  }
}

async function uploadPendingImagesForSpace(spaceId) {
  if (!drive.isConfigured()) return;
  const spaceData = state.data[spaceId];
  let modified = false;
  for (const order of spaceData.orders || []) {
    for (const item of order.items || []) {
      for (const img of item.images || []) {
        if (!img.fileId && img.localId) {
          const dataUrl = await getLocalMedia(img.localId);
          if (dataUrl) {
            const uploaded = await drive.uploadImage(spaceId, order.id, dataUrl, img.filename || 'ref.jpg', 'image/jpeg');
            img.fileId = uploaded.fileId;
            img.thumbUrl = uploaded.thumbUrl;
            img.viewUrl = uploaded.viewUrl;
            modified = true;
          }
        }
      }
    }
  }
  if (modified) {
    state.data[spaceId] = await saveSpaceData(spaceId, spaceData);
  }
}

async function syncBidirectional(silent = false) {
  if (!drive.isConfigured()) {
    if (!silent) {
      state.tab = 'settings';
      state.selectedOrderId = null;
      renderAll();
      showToast('Configura tu enlace de Google Drive para activar la sincronización.');
    }
    return;
  }

  updateSyncIndicator('syncing');
  try {
    const remote = await drive.pullAll();

    for (const sp of ['totem', 'ot']) {
      const localData = state.data[sp];
      const remoteData = remote[sp];

      if (
        !remoteData &&
        (localData.orders.length ||
          localData.quotes.length ||
          (localData.finances?.length || 0) ||
          (localData.stock?.length || 0))
      ) {
        // First push from local to Drive
        await uploadPendingImagesForSpace(sp);
        await drive.pushSpace(sp, state.data[sp]);
      } else if (remoteData) {
        const localTime = Date.parse(localData.updatedAt || 0) || 0;
        const remoteTime = Date.parse(remoteData.updatedAt || 0) || 0;
        const localHasData =
          localData.orders.length > 0 ||
          localData.quotes.length > 0 ||
          (localData.finances?.length || 0) > 0 ||
          (localData.stock?.length || 0) > 0;
        const remoteHasData =
          (remoteData.orders?.length || 0) > 0 ||
          (remoteData.quotes?.length || 0) > 0 ||
          (remoteData.finances?.length || 0) > 0 ||
          (remoteData.stock?.length || 0) > 0;

        if (remoteTime > localTime || (!localHasData && remoteHasData)) {
          state.data[sp] = await saveSpaceData(sp, {
            ...createEmptySpace(sp),
            ...remoteData,
            finances: Array.isArray(remoteData.finances) ? remoteData.finances : [],
            stock: Array.isArray(remoteData.stock) ? remoteData.stock : [],
            id: sp
          });
        } else if (localTime > remoteTime) {
          await uploadPendingImagesForSpace(sp);
          await drive.pushSpace(sp, state.data[sp]);
        }
      }
    }

    const now = new Date().toISOString();
    state.settings.lastSync = now;
    await setSetting('lastSync', now);
    updateSyncIndicator('synced');
    renderAll();
    if (!silent) showToast('Sincronizado con Google Drive.');
  } catch (err) {
    console.error('Sync error:', err);
    updateSyncIndicator('error');
    if (!silent) showToast(`Error al sincronizar: ${err.message}`);
  }
}

async function resolveImageSrc(imgObj) {
  if (!imgObj) return '';
  if (imgObj.localId) {
    if (mediaUrlCache.has(imgObj.localId)) return mediaUrlCache.get(imgObj.localId);
    const localDataUrl = await getLocalMedia(imgObj.localId);
    if (localDataUrl) {
      mediaUrlCache.set(imgObj.localId, localDataUrl);
      return localDataUrl;
    }
  }
  if (imgObj.thumbUrl) return imgObj.thumbUrl;
  if (imgObj.fileId) return `https://drive.google.com/thumbnail?id=${imgObj.fileId}&sz=w1200`;
  return '';
}

/* ==========================================================================
   HEADER Y NAVEGACIÓN
   ========================================================================== */
function updateHeaderChrome() {
  const meta = SPACE_META[state.space];
  document.getElementById('logoTotem').hidden = state.space !== 'totem';
  document.getElementById('logoOt').hidden = state.space !== 'ot';
  document.getElementById('brandSubTitle').innerHTML = `<strong>${esc(meta.subTitle)}</strong>`;
  document.getElementById('brandSubDesc').textContent = meta.subDesc;
  document.getElementById('spaceRibbonTag').innerHTML = `<span>${esc(meta.ribbon)}</span>`;

  document.getElementById('switchTotem').setAttribute('aria-pressed', String(state.space === 'totem'));
  document.getElementById('switchOt').setAttribute('aria-pressed', String(state.space === 'ot'));

  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset.tab === state.tab));
  });

  updateHeaderCounts();
}

function updateHeaderCounts() {
  const sp = currentSpaceData();
  const ordersEl = document.getElementById('tabOrdersCount');
  const quotesEl = document.getElementById('tabQuotesCount');
  const financesEl = document.getElementById('tabFinancesCount');
  const stockEl = document.getElementById('tabStockCount');
  if (ordersEl) ordersEl.textContent = String((sp.orders || []).length);
  if (quotesEl) quotesEl.textContent = String((sp.quotes || []).length);
  if (financesEl) financesEl.textContent = String((sp.finances || []).length);
  if (stockEl) stockEl.textContent = String((sp.stock || []).length);
}

function switchSpace(newSpace) {
  if (newSpace !== 'totem' && newSpace !== 'ot') return;
  state.space = newSpace;
  state.selectedOrderId = null;
  state.orderSearch = '';
  state.orderFilter = 'all';
  state.quoteSearch = '';
  state.financeSearch = '';
  state.stockSearch = '';
  state.stockCategory = 'all';
  try { localStorage.setItem('totem_active_space', newSpace); } catch {}
  renderAll();
}

function switchTab(newTab) {
  state.tab = VALID_TABS.includes(newTab) ? newTab : 'orders';
  state.selectedOrderId = null;
  renderAll();
}

/* ==========================================================================
   RENDERIZADO PRINCIPAL
   ========================================================================== */
function renderAll() {
  updateHeaderChrome();
  renderMain();
}

function renderMain() {
  const main = document.getElementById('appMain');
  if (state.tab === 'orders') {
    if (state.selectedOrderId) {
      renderOrderDetail(main);
    } else {
      renderOrdersList(main);
    }
  } else if (state.tab === 'quotes') {
    renderQuotesList(main);
  } else if (state.tab === 'finances') {
    renderFinances(main);
  } else if (state.tab === 'stock') {
    renderStock(main);
  } else if (state.tab === 'settings') {
    renderSettings(main);
  } else {
    state.tab = 'orders';
    renderOrdersList(main);
  }
}

/* ==========================================================================
   VISTA 1: PEDIDOS AGRUPADOS (LISTADO)
   ========================================================================== */
function renderOrdersList(container) {
  const meta = SPACE_META[state.space];
  const sp = currentSpaceData();
  const orders = sp.orders || [];

  const totalOrders = orders.length;
  const activeOrders = orders.filter((o) => getOrderOverallStatus(o) !== 'entregado').length;
  const totalPieces = orders.reduce((sum, o) => sum + getOrderStats(o).totalPieces, 0);
  const inProdCount = orders.reduce(
    (sum, o) => sum + (o.items || []).filter((i) => i.status === 'produccion').length,
    0
  );

  const q = state.orderSearch.trim().toLowerCase();
  const filtered = orders.filter((o) => {
    const overall = getOrderOverallStatus(o);
    if (state.orderFilter !== 'all' && overall !== state.orderFilter) return false;
    if (!q) return true;
    const matchOrder =
      (o.client || '').toLowerCase().includes(q) ||
      (o.code || '').toLowerCase().includes(q) ||
      (o.notes || '').toLowerCase().includes(q);
    const matchItem = (o.items || []).some(
      (i) => (i.name || '').toLowerCase().includes(q) || (i.size || '').toLowerCase().includes(q)
    );
    return matchOrder || matchItem;
  });

  container.innerHTML = `
    <section class="section-hero">
      <div class="section-hero-title">
        <span class="hero-kicker">
          <svg class="reg-mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
            <circle cx="12" cy="12" r="6"></circle><path d="M12 2v20M2 12h20"></path>
          </svg>
          <span>${esc(meta.name)} /// GESTIÓN DE PEDIDOS</span>
        </span>
        <h1>Pedidos ${esc(meta.name)}</h1>
      </div>
      <button type="button" class="btn btn-primary" id="newOrderBtn">+ Nuevo Pedido</button>
    </section>

    <div class="stats-strip">
      <div class="stat-cell">
        <span class="stat-value">${totalOrders}</span>
        <span class="stat-label">Pedidos Totales</span>
      </div>
      <div class="stat-cell">
        <span class="stat-value t-accent">${activeOrders}</span>
        <span class="stat-label">Activos</span>
      </div>
      <div class="stat-cell">
        <span class="stat-value">${inProdCount}</span>
        <span class="stat-label">Art. En Producción</span>
      </div>
      <div class="stat-cell">
        <span class="stat-value">${totalPieces}</span>
        <span class="stat-label">Prendas / Piezas</span>
      </div>
    </div>

    <div class="toolbar">
      <div class="search-box">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <circle cx="11" cy="11" r="8"></circle><path d="m21 21-4.3-4.3"></path>
        </svg>
        <input type="search" id="orderSearchInput" value="${esc(state.orderSearch)}" placeholder="Buscar cliente, código o prenda...">
      </div>
      <div class="filter-pills" role="group" aria-label="Filtrar pedidos por estatus">
        ${[
          { id: 'all', label: 'Todos' },
          { id: 'pendiente', label: 'Pendiente' },
          { id: 'produccion', label: 'Producción' },
          { id: 'listo', label: 'Listo' },
          { id: 'entregado', label: 'Entregado' }
        ]
          .map(
            (f) =>
              `<button type="button" class="filter-pill" data-order-filter="${f.id}" aria-pressed="${state.orderFilter === f.id}">${f.label}</button>`
          )
          .join('')}
      </div>
    </div>

    ${
      filtered.length === 0
        ? `
      <div class="empty-state">
        <span class="empty-state-tape">/// ${esc(meta.name)} — SIN PEDIDOS ${state.orderFilter !== 'all' || q ? 'CON ESTE FILTRO' : 'TODAVÍA'} ///</span>
        <p class="t-muted" style="margin:0; max-width: 440px;">
          Agrupa los artículos por cliente (ej. "Pedido Cliente A") y controla tallas, cantidades, referencias visuales y estatus individual de cada prenda.
        </p>
        <div style="display:flex; gap:10px; flex-wrap:wrap; justify-content:center; margin-top:6px;">
          <button type="button" class="btn btn-primary" id="emptyNewOrderBtn">+ Crear Primer Pedido</button>
          ${
            orders.length === 0
              ? `<button type="button" class="btn" id="seedDemoOrderBtn">Cargar Ejemplo</button>`
              : ''
          }
        </div>
      </div>
    `
        : `
      <div class="orders-grid">
        ${filtered
          .map((order) => {
            const overall = getOrderOverallStatus(order);
            const stats = getOrderStats(order);
            const previewItems = (order.items || []).slice(0, 3);
            const extraCount = Math.max(0, (order.items || []).length - 3);
            return `
              <article class="order-card" data-open-order="${esc(order.id)}" tabindex="0">
                <div class="order-card-head">
                  <span class="code-badge">${esc(order.code)}</span>
                  <span class="status-chip" data-status="${esc(overall)}">${esc(statusLabel(overall))}</span>
                </div>
                <div class="order-card-body">
                  <h2 class="order-client">${esc(order.client)}</h2>
                  <div class="order-meta-row">
                    <span>${stats.totalArticles} ART. / ${stats.totalPieces} PZAS</span>
                    <span>ENTREGA: ${esc(formatDateShort(order.dueDate))}</span>
                    ${stats.totalAmount > 0 ? `<span class="t-accent">${esc(formatMoney(stats.totalAmount))}</span>` : ''}
                  </div>
                  ${
                    previewItems.length > 0
                      ? `
                    <div class="order-preview-items">
                      ${previewItems
                        .map(
                          (it) => `
                        <div class="preview-item-row">
                          <span class="preview-item-name">${esc(it.name)} <span class="t-mono t-muted">· ${esc(it.size)} ×${esc(it.qty)}</span></span>
                          <span class="status-chip" data-status="${esc(it.status)}">${esc(statusLabel(it.status))}</span>
                        </div>
                      `
                        )
                        .join('')}
                      ${extraCount > 0 ? `<span class="t-mono t-muted">+ ${extraCount} artículo(s) más...</span>` : ''}
                    </div>
                  `
                      : `<span class="t-mono t-muted">Sin artículos aún — toca para agregar</span>`
                  }
                </div>
                <div class="order-progress">
                  <div class="progress-header">
                    <span>PROGRESO DEL PEDIDO</span>
                    <span>${stats.readyArticles}/${stats.totalArticles} LISTOS (${stats.progress}%)</span>
                  </div>
                  <div class="progress-track">
                    <div class="progress-fill ${stats.progress === 100 && stats.totalArticles > 0 ? 'is-complete' : ''}" style="width:${stats.progress}%"></div>
                  </div>
                </div>
              </article>
            `;
          })
          .join('')}
      </div>
    `
    }
  `;

  container.querySelector('#newOrderBtn')?.addEventListener('click', () => openOrderModal());
  container.querySelector('#emptyNewOrderBtn')?.addEventListener('click', () => openOrderModal());
  container.querySelector('#seedDemoOrderBtn')?.addEventListener('click', seedExampleOrder);

  const searchInput = container.querySelector('#orderSearchInput');
  searchInput?.addEventListener('input', (e) => {
    state.orderSearch = e.target.value;
    renderOrdersList(container);
    const nextInput = container.querySelector('#orderSearchInput');
    if (nextInput) {
      nextInput.focus();
      nextInput.setSelectionRange(nextInput.value.length, nextInput.value.length);
    }
  });

  container.querySelectorAll('[data-order-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.orderFilter = btn.dataset.orderFilter;
      renderOrdersList(container);
    });
  });

  container.querySelectorAll('[data-open-order]').forEach((card) => {
    const open = () => {
      state.selectedOrderId = card.dataset.openOrder;
      renderMain();
    };
    card.addEventListener('click', open);
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        open();
      }
    });
  });
}

/* ==========================================================================
   VISTA 2: DETALLE DE PEDIDO (ARTÍCULOS + ESTATUS INDIVIDUAL + REFERENCIAS)
   ========================================================================== */
function renderOrderDetail(container) {
  const sp = currentSpaceData();
  const order = (sp.orders || []).find((o) => o.id === state.selectedOrderId);
  if (!order) {
    state.selectedOrderId = null;
    renderOrdersList(container);
    return;
  }

  const overall = getOrderOverallStatus(order);
  const stats = getOrderStats(order);
  const cleanPhone = (order.phone || '').replace(/[^\d+]/g, '');

  container.innerHTML = `
    <div class="detail-backbar">
      <button type="button" class="btn btn-sm" id="backToOrdersBtn">← Volver a Pedidos</button>
      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        <button type="button" class="btn btn-sm" id="editOrderBtn">Editar Pedido</button>
        <button type="button" class="btn btn-sm btn-danger" id="deleteOrderBtn">Eliminar Pedido</button>
      </div>
    </div>

    <section class="order-detail-banner">
      <div class="detail-banner-top">
        <div>
          <div style="display:flex; align-items:center; gap:8px; margin-bottom:6px; flex-wrap:wrap;">
            <span class="code-badge">${esc(order.code)}</span>
            <span class="status-chip" data-status="${esc(overall)}">${esc(statusLabel(overall))}</span>
          </div>
          <h1 class="t-display" style="font-size:clamp(2rem, 5vw, 2.8rem);">${esc(order.client)}</h1>
        </div>
        <div style="text-align:right;">
          <span class="t-mono t-muted" style="display:block;">PROGRESO</span>
          <span class="t-display t-accent" style="font-size:2.2rem;">${stats.readyArticles}/${stats.totalArticles}</span>
        </div>
      </div>

      <div class="progress-track">
        <div class="progress-fill ${stats.progress === 100 && stats.totalArticles > 0 ? 'is-complete' : ''}" style="width:${stats.progress}%"></div>
      </div>

      <div class="detail-info-grid">
        <div class="info-block">
          <label>Fecha Entrega</label>
          <span>${esc(formatDateShort(order.dueDate))}</span>
        </div>
        <div class="info-block">
          <label>Total Piezas</label>
          <span>${stats.totalPieces} unidades (${stats.totalArticles} artículos)</span>
        </div>
        <div class="info-block">
          <label>Monto Estimado</label>
          <span class="t-accent" style="font-weight:600;">${esc(formatMoney(stats.totalAmount))}</span>
        </div>
        ${
          order.phone
            ? `
          <div class="info-block">
            <label>Contacto</label>
            <a href="https://wa.me/${esc(cleanPhone.replace(/^\+/, ''))}" target="_blank" rel="noopener">${esc(order.phone)} ↗</a>
          </div>
        `
            : ''
        }
      </div>
      ${order.notes ? `<p class="t-muted" style="margin:0; font-size:0.9rem; border-top:1px dashed var(--border); padding-top:10px;">${esc(order.notes)}</p>` : ''}
    </section>

    <div class="items-section-head">
      <div>
        <h2 class="t-display" style="font-size:1.8rem;">Artículos del Pedido</h2>
        <span class="t-mono t-muted">ACTUALIZA EL ESTATUS DE CADA PRENDA INDIVIDUALMENTE</span>
      </div>
      <button type="button" class="btn btn-primary" id="addItemBtn">+ Agregar Artículo</button>
    </div>

    ${
      !(order.items || []).length
        ? `
      <div class="empty-state">
        <span class="empty-state-tape">/// SIN ARTÍCULOS EN ESTE PEDIDO ///</span>
        <p class="t-muted" style="margin:0;">Agrega franelas, tallas, cantidades, enlaces o fotos de referencia del diseño.</p>
        <button type="button" class="btn btn-primary" id="emptyAddItemBtn">+ Agregar Primer Artículo</button>
      </div>
    `
        : `
      <div class="items-list">
        ${order.items
          .map((item) => {
            const imgs = item.images || [];
            const links = item.links || [];
            return `
              <article class="item-card" data-item-id="${esc(item.id)}">
                <div class="item-card-top">
                  <div class="item-title-block">
                    <h3 class="item-name">${esc(item.name)}</h3>
                    <div class="item-specs">
                      <span class="spec-tag">TALLA: <strong>${esc(item.size)}</strong></span>
                      <span class="spec-tag">CANT: <strong>${esc(item.qty)}</strong></span>
                      ${item.color ? `<span class="spec-tag">${esc(item.color)}</span>` : ''}
                      ${item.technique ? `<span class="spec-tag">${esc(item.technique)}</span>` : ''}
                      ${Number(item.price) > 0 ? `<span class="spec-tag">${esc(formatMoney(Number(item.price) * Number(item.qty)))}</span>` : ''}
                    </div>
                  </div>
                  <div class="item-controls">
                    <select class="status-select" data-item-status="${esc(item.id)}" aria-label="Estatus de ${esc(item.name)}">
                      ${ITEM_STATUSES.map(
                        (st) => `<option value="${st.id}" ${item.status === st.id ? 'selected' : ''}>${st.label}</option>`
                      ).join('')}
                    </select>
                    <button type="button" class="btn btn-sm" data-edit-item="${esc(item.id)}">Editar</button>
                    <button type="button" class="btn btn-sm btn-danger" data-delete-item="${esc(item.id)}" aria-label="Eliminar artículo">✕</button>
                  </div>
                </div>

                ${item.notes ? `<p class="t-muted" style="margin:0; font-size:0.86rem;">${esc(item.notes)}</p>` : ''}

                ${
                  imgs.length > 0 || links.length > 0
                    ? `
                  <div class="refs-area">
                    <span class="t-mono t-muted">REFERENCIAS DE DISEÑO</span>
                    ${
                      imgs.length > 0
                        ? `
                      <div class="ref-thumbs">
                        ${imgs
                          .map(
                            (img, idx) => `
                          <button type="button" class="ref-thumb-btn" data-open-lightbox="${esc(item.id)}:${idx}" title="Ver imagen completa">
                            <img data-resolve-img="${esc(item.id)}:${idx}" alt="Referencia ${idx + 1}">
                            <span class="ref-thumb-badge">${img.fileId ? 'DRIVE' : 'LOCAL'}</span>
                          </button>
                        `
                          )
                          .join('')}
                      </div>
                    `
                        : ''
                    }
                    ${
                      links.length > 0
                        ? `
                      <div class="ref-links">
                        ${links
                          .map(
                            (url) => `
                          <a class="ref-link-pill" href="${esc(url)}" target="_blank" rel="noopener noreferrer">
                            <span>↗ ${esc(url.replace(/^https?:\/\//, ''))}</span>
                          </a>
                        `
                          )
                          .join('')}
                      </div>
                    `
                        : ''
                    }
                  </div>
                `
                    : ''
                }
              </article>
            `;
          })
          .join('')}
      </div>
    `
    }
  `;

  // Wire buttons
  container.querySelector('#backToOrdersBtn')?.addEventListener('click', () => {
    state.selectedOrderId = null;
    renderMain();
  });
  container.querySelector('#editOrderBtn')?.addEventListener('click', () => openOrderModal(order));
  container.querySelector('#deleteOrderBtn')?.addEventListener('click', () => requestDeleteOrder(order));
  container.querySelector('#addItemBtn')?.addEventListener('click', () => openItemModal());
  container.querySelector('#emptyAddItemBtn')?.addEventListener('click', () => openItemModal());

  // Wire quick status dropdown per item
  container.querySelectorAll('[data-item-status]').forEach((sel) => {
    sel.addEventListener('change', async (e) => {
      const itemId = sel.dataset.itemStatus;
      const item = (order.items || []).find((i) => i.id === itemId);
      if (!item) return;
      item.status = e.target.value;
      await persistCurrentSpace(true);
      renderOrderDetail(container);
      showToast(`"${item.name}" → ${statusLabel(item.status)}`);
    });
  });

  // Wire edit & delete item
  container.querySelectorAll('[data-edit-item]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = (order.items || []).find((i) => i.id === btn.dataset.editItem);
      if (item) openItemModal(item);
    });
  });

  container.querySelectorAll('[data-delete-item]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = (order.items || []).find((i) => i.id === btn.dataset.deleteItem);
      if (item) requestDeleteItem(order, item);
    });
  });

  // Resolve thumbnails asynchronously from IndexedDB or Drive
  container.querySelectorAll('[data-resolve-img]').forEach(async (imgEl) => {
    const [itemId, idxStr] = imgEl.dataset.resolveImg.split(':');
    const item = (order.items || []).find((i) => i.id === itemId);
    const imgObj = item?.images?.[Number(idxStr)];
    if (!imgObj) return;
    const src = await resolveImageSrc(imgObj);
    if (src) imgEl.src = src;
  });

  // Wire lightbox
  container.querySelectorAll('[data-open-lightbox]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const [itemId, idxStr] = btn.dataset.openLightbox.split(':');
      const item = (order.items || []).find((i) => i.id === itemId);
      const imgObj = item?.images?.[Number(idxStr)];
      if (!imgObj) return;
      let src = await resolveImageSrc(imgObj);
      const dialog = document.getElementById('lightboxDialog');
      const imgEl = document.getElementById('lightboxImg');
      const titleEl = document.getElementById('lightboxTitle');
      const driveLink = document.getElementById('lightboxDriveLink');
      titleEl.textContent = `${item.name} — Referencia ${Number(idxStr) + 1}`;
      imgEl.src = src;
      if (imgObj.viewUrl) {
        driveLink.href = imgObj.viewUrl;
        driveLink.hidden = false;
      } else {
        driveLink.hidden = true;
      }
      dialog.showModal();
    });
  });
}

/* ==========================================================================
   VISTA 3: COTIZACIONES (SEPARADAS POR TOTEM Y OT)
   ========================================================================== */
function renderQuotesList(container) {
  const meta = SPACE_META[state.space];
  const sp = currentSpaceData();
  const quotes = sp.quotes || [];

  const q = state.quoteSearch.trim().toLowerCase();
  const filtered = quotes.filter((qt) => {
    if (!q) return true;
    return (
      (qt.client || '').toLowerCase().includes(q) ||
      (qt.code || '').toLowerCase().includes(q) ||
      (qt.lines || []).some((l) => (l.desc || '').toLowerCase().includes(q))
    );
  });

  const approvedTotal = quotes
    .filter((qt) => qt.status === 'aprobada')
    .reduce((sum, qt) => sum + getQuoteTotals(qt).total, 0);

  container.innerHTML = `
    <section class="section-hero">
      <div class="section-hero-title">
        <span class="hero-kicker">
          <svg class="reg-mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
            <circle cx="12" cy="12" r="6"></circle><path d="M12 2v20M2 12h20"></path>
          </svg>
          <span>${esc(meta.name)} /// PRESUPUESTOS</span>
        </span>
        <h1>Cotizaciones ${esc(meta.name)}</h1>
      </div>
      <button type="button" class="btn btn-primary" id="newQuoteBtn">+ Nueva Cotización</button>
    </section>

    <div class="stats-strip">
      <div class="stat-cell">
        <span class="stat-value">${quotes.length}</span>
        <span class="stat-label">Cotizaciones</span>
      </div>
      <div class="stat-cell">
        <span class="stat-value">${quotes.filter((x) => x.status === 'enviada').length}</span>
        <span class="stat-label">Enviadas</span>
      </div>
      <div class="stat-cell">
        <span class="stat-value t-accent">${quotes.filter((x) => x.status === 'aprobada').length}</span>
        <span class="stat-label">Aprobadas</span>
      </div>
      <div class="stat-cell">
        <span class="stat-value">${esc(formatMoney(approvedTotal))}</span>
        <span class="stat-label">Total Aprobado</span>
      </div>
    </div>

    <div class="toolbar">
      <div class="search-box">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <circle cx="11" cy="11" r="8"></circle><path d="m21 21-4.3-4.3"></path>
        </svg>
        <input type="search" id="quoteSearchInput" value="${esc(state.quoteSearch)}" placeholder="Buscar cotización por cliente o artículo...">
      </div>
    </div>

    ${
      filtered.length === 0
        ? `
      <div class="empty-state">
        <span class="empty-state-tape">/// SIN COTIZACIONES EN ${esc(meta.name)} ///</span>
        <p class="t-muted" style="margin:0; max-width:440px;">
          Crea presupuestos detallados, cópialos listos para WhatsApp, guárdalos en PDF o conviértelos en pedido con 1 toque.
        </p>
        <button type="button" class="btn btn-primary" id="emptyNewQuoteBtn">+ Crear Primera Cotización</button>
      </div>
    `
        : `
      <div class="quotes-list">
        ${filtered
          .map((qt) => {
            const totals = getQuoteTotals(qt);
            const cur = qt.currency || '$';
            return `
              <article class="quote-card">
                <div class="quote-card-head">
                  <span class="code-badge">${esc(qt.code)}</span>
                  <span class="status-chip" data-status="${esc(qt.status)}">${esc(statusLabel(qt.status, QUOTE_STATUSES))}</span>
                </div>
                <div class="quote-card-body">
                  <h2 class="order-client">${esc(qt.client)}</h2>
                  <div class="order-meta-row">
                    <span>${(qt.lines || []).length} CONCEPTOS</span>
                    <span>VÁLIDA: ${esc(formatDateShort(qt.validUntil))}</span>
                  </div>
                  <div class="order-preview-items">
                    ${(qt.lines || [])
                      .slice(0, 3)
                      .map(
                        (l) => `
                      <div class="preview-item-row">
                        <span class="preview-item-name">${esc(l.desc)} ${l.size ? `<span class="t-mono t-muted">(${esc(l.size)})</span>` : ''}</span>
                        <span class="t-mono">${esc(l.qty)} × ${esc(formatMoney(l.price, cur))}</span>
                      </div>
                    `
                      )
                      .join('')}
                  </div>
                  <div class="quote-total-row">
                    <span class="t-mono t-muted">TOTAL</span>
                    <span class="quote-total-amount">${esc(formatMoney(totals.total, cur))}</span>
                  </div>
                </div>
                <div class="quote-card-actions">
                  <button type="button" class="btn btn-sm btn-primary" data-convert-quote="${esc(qt.id)}" title="Convertir en pedido agrupado">→ Pedido</button>
                  <button type="button" class="btn btn-sm" data-wa-quote="${esc(qt.id)}">WhatsApp</button>
                  <button type="button" class="btn btn-sm" data-print-quote="${esc(qt.id)}">PDF</button>
                  <button type="button" class="btn btn-sm" data-edit-quote="${esc(qt.id)}">Editar</button>
                  <button type="button" class="btn btn-sm btn-danger" data-delete-quote="${esc(qt.id)}" aria-label="Eliminar cotización">✕</button>
                </div>
              </article>
            `;
          })
          .join('')}
      </div>
    `
    }
  `;

  container.querySelector('#newQuoteBtn')?.addEventListener('click', () => openQuoteModal());
  container.querySelector('#emptyNewQuoteBtn')?.addEventListener('click', () => openQuoteModal());

  const searchInput = container.querySelector('#quoteSearchInput');
  searchInput?.addEventListener('input', (e) => {
    state.quoteSearch = e.target.value;
    renderQuotesList(container);
    const next = container.querySelector('#quoteSearchInput');
    if (next) {
      next.focus();
      next.setSelectionRange(next.value.length, next.value.length);
    }
  });

  container.querySelectorAll('[data-edit-quote]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const qt = quotes.find((x) => x.id === btn.dataset.editQuote);
      if (qt) openQuoteModal(qt);
    });
  });

  container.querySelectorAll('[data-delete-quote]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const qt = quotes.find((x) => x.id === btn.dataset.deleteQuote);
      if (qt) requestDeleteQuote(qt);
    });
  });

  container.querySelectorAll('[data-wa-quote]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const qt = quotes.find((x) => x.id === btn.dataset.waQuote);
      if (!qt) return;
      const text = buildQuoteWhatsAppText(qt);
      try {
        await navigator.clipboard.writeText(text);
        showToast('Resumen de cotización copiado para WhatsApp.');
      } catch {
        showToast('No se pudo copiar automáticamente.');
      }
    });
  });

  container.querySelectorAll('[data-print-quote]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const qt = quotes.find((x) => x.id === btn.dataset.printQuote);
      if (qt) printQuote(qt);
    });
  });

  container.querySelectorAll('[data-convert-quote]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const qt = quotes.find((x) => x.id === btn.dataset.convertQuote);
      if (qt) await convertQuoteToOrder(qt);
    });
  });
}

/* ==========================================================================
   VISTA 3B: FINANZAS (CAPITAL EN USD, USDT Y BS + INGRESOS Y PAGOS)
   ========================================================================== */
function financeCurrencyPrefix(code) {
  if (code === 'VES') return 'Bs ';
  if (code === 'USDT') return 'USDT ';
  return '$';
}

function computeFinanceSummary(entries) {
  let usdIn = 0;
  let usdOut = 0;
  let usdtIn = 0;
  let usdtOut = 0;
  let vesIn = 0;
  let vesOut = 0;
  for (const e of entries) {
    const amt = Number(e.amount) || 0;
    if (e.currency === 'VES') {
      if (e.type === 'pago') vesOut += amt;
      else vesIn += amt;
    } else if (e.currency === 'USDT') {
      if (e.type === 'pago') usdtOut += amt;
      else usdtIn += amt;
    } else {
      if (e.type === 'pago') usdOut += amt;
      else usdIn += amt;
    }
  }
  return {
    usdIn,
    usdOut,
    usdBalance: usdIn - usdOut,
    usdtIn,
    usdtOut,
    usdtBalance: usdtIn - usdtOut,
    vesIn,
    vesOut,
    vesBalance: vesIn - vesOut
  };
}

function getFinanceEntriesForScope() {
  if (state.financeScope === 'combined') {
    const totemList = (state.data.totem.finances || []).map((e) => ({ ...e, _space: 'totem' }));
    const otList = (state.data.ot.finances || []).map((e) => ({ ...e, _space: 'ot' }));
    return [...totemList, ...otList].sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || ''));
  }
  return (currentSpaceData().finances || [])
    .map((e) => ({ ...e, _space: state.space }))
    .sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || ''));
}

function renderFinances(container) {
  const meta = SPACE_META[state.space];
  const entries = getFinanceEntriesForScope();
  const summary = computeFinanceSummary(entries);
  const rate = Number(state.settings.exchangeRate) || 0;
  const combinedUsdEquiv = rate > 0 ? summary.usdBalance + summary.usdtBalance + summary.vesBalance / rate : null;

  const q = state.financeSearch.trim().toLowerCase();
  const filtered = entries.filter((item) => {
    if (state.financeFilter === 'ingreso' && item.type !== 'ingreso') return false;
    if (state.financeFilter === 'pago' && item.type !== 'pago') return false;
    if (state.financeFilter === 'USD' && item.currency !== 'USD') return false;
    if (state.financeFilter === 'USDT' && item.currency !== 'USDT') return false;
    if (state.financeFilter === 'VES' && item.currency !== 'VES') return false;
    if (!q) return true;
    return (
      (item.concept || '').toLowerCase().includes(q) ||
      (item.category || '').toLowerCase().includes(q) ||
      (item.method || '').toLowerCase().includes(q) ||
      (item.notes || '').toLowerCase().includes(q)
    );
  });

  const scopeLabel = state.financeScope === 'combined' ? 'TOTEM + OT (TOTAL)' : meta.name;

  container.innerHTML = `
    <section class="section-hero">
      <div class="section-hero-title">
        <span class="hero-kicker">
          <svg class="reg-mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
            <circle cx="12" cy="12" r="6"></circle><path d="M12 2v20M2 12h20"></path>
          </svg>
          <span>${esc(scopeLabel)} /// CONTROL DE CAPITAL</span>
        </span>
        <h1>Finanzas ${esc(state.financeScope === 'combined' ? 'Totales' : meta.name)}</h1>
      </div>
      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        <button type="button" class="btn btn-primary" id="newIncomeBtn">+ Ingreso</button>
        <button type="button" class="btn btn-invert" id="newPaymentBtn">− Pago</button>
      </div>
    </section>

    <!-- Selector de vista: Solo apartado actual vs Total combinado -->
    <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; margin-bottom:14px;">
      <div class="filter-pills" role="group" aria-label="Alcance de finanzas">
        <button type="button" class="filter-pill" data-fin-scope="current" aria-pressed="${state.financeScope === 'current'}">Solo ${esc(meta.name)}</button>
        <button type="button" class="filter-pill" data-fin-scope="combined" aria-pressed="${state.financeScope === 'combined'}">Combinado (TOTEM + OT)</button>
      </div>
      <span class="t-mono t-muted">${entries.length} MOVIMIENTO(S) REGISTRADO(S)</span>
    </div>

    <!-- Tarjetas de Capital Disponible -->
    <div class="capital-grid">
      <article class="capital-card is-highlight">
        <div class="capital-card-top">
          <span class="t-mono t-muted">CAPITAL DISPONIBLE USD</span>
          <span class="code-badge">USD $</span>
        </div>
        <div class="capital-amount ${summary.usdBalance < 0 ? 'is-negative' : ''}">
          ${summary.usdBalance < 0 ? '−' : ''}${esc(formatMoney(Math.abs(summary.usdBalance), '$'))}
        </div>
        <div class="capital-breakdown">
          <span>INGRESOS: <span class="val-in">+${esc(formatMoney(summary.usdIn, '$'))}</span></span>
          <span>PAGOS: <span class="val-out">−${esc(formatMoney(summary.usdOut, '$'))}</span></span>
        </div>
      </article>

      <article class="capital-card is-highlight">
        <div class="capital-card-top">
          <span class="t-mono t-muted">CAPITAL DISPONIBLE USDT</span>
          <span class="code-badge">USDT</span>
        </div>
        <div class="capital-amount ${summary.usdtBalance < 0 ? 'is-negative' : ''}">
          ${summary.usdtBalance < 0 ? '−' : ''}${esc(formatMoney(Math.abs(summary.usdtBalance), 'USDT '))}
        </div>
        <div class="capital-breakdown">
          <span>INGRESOS: <span class="val-in">+${esc(formatMoney(summary.usdtIn, 'USDT '))}</span></span>
          <span>PAGOS: <span class="val-out">−${esc(formatMoney(summary.usdtOut, 'USDT '))}</span></span>
        </div>
      </article>

      <article class="capital-card is-highlight">
        <div class="capital-card-top">
          <span class="t-mono t-muted">CAPITAL DISPONIBLE BOLÍVARES</span>
          <span class="code-badge">VES Bs</span>
        </div>
        <div class="capital-amount ${summary.vesBalance < 0 ? 'is-negative' : ''}">
          ${summary.vesBalance < 0 ? '−' : ''}${esc(formatMoney(Math.abs(summary.vesBalance), 'Bs '))}
        </div>
        <div class="capital-breakdown">
          <span>INGRESOS: <span class="val-in">+${esc(formatMoney(summary.vesIn, 'Bs '))}</span></span>
          <span>PAGOS: <span class="val-out">−${esc(formatMoney(summary.vesOut, 'Bs '))}</span></span>
        </div>
      </article>

      ${
        combinedUsdEquiv !== null
          ? `
        <article class="capital-card">
          <div class="capital-card-top">
            <span class="t-mono t-muted">CAPITAL TOTAL EQUIVALENTE</span>
            <span class="code-badge">USD + USDT + BS</span>
          </div>
          <div class="capital-amount ${combinedUsdEquiv < 0 ? 'is-negative' : ''}">
            ${combinedUsdEquiv < 0 ? '−' : ''}${esc(formatMoney(Math.abs(combinedUsdEquiv), '$'))}
          </div>
          <div class="capital-breakdown">
            <span>TASA REF.: ${esc(rate.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }))} Bs/$</span>
            <span class="t-accent">UNIFICADO</span>
          </div>
        </article>
      `
          : ''
      }
    </div>

    <!-- Barra de Tasa de Referencia Opcional -->
    <div class="rate-bar">
      <div>
        <span class="t-mono" style="display:block;">TASA DE REFERENCIA (OPCIONAL)</span>
        <span class="t-muted" style="font-size:0.8rem;">Coloca la tasa Bs/$ del día para ver tu capital total unificado (USD + USDT + Bs).</span>
      </div>
      <div class="rate-input-group">
        <label for="exchangeRateInput" class="t-mono t-muted">1 $ =</label>
        <input type="number" id="exchangeRateInput" min="0" step="0.01" value="${rate > 0 ? esc(rate) : ''}" placeholder="Ej: 52.50">
        <span class="t-mono t-muted">Bs</span>
        <button type="button" class="btn btn-sm" id="saveRateBtn">Aplicar</button>
      </div>
    </div>

    <!-- Buscador y Filtros -->
    <div class="toolbar">
      <div class="search-box">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <circle cx="11" cy="11" r="8"></circle><path d="m21 21-4.3-4.3"></path>
        </svg>
        <input type="search" id="financeSearchInput" value="${esc(state.financeSearch)}" placeholder="Buscar concepto, categoría, método o nota...">
      </div>
      <div class="filter-pills" role="group" aria-label="Filtrar movimientos">
        ${[
          { id: 'all', label: 'Todos' },
          { id: 'ingreso', label: 'Ingresos' },
          { id: 'pago', label: 'Pagos' },
          { id: 'USD', label: 'USD ($)' },
          { id: 'USDT', label: 'USDT' },
          { id: 'VES', label: 'Bs' }
        ]
          .map(
            (f) =>
              `<button type="button" class="filter-pill" data-fin-filter="${f.id}" aria-pressed="${state.financeFilter === f.id}">${f.label}</button>`
          )
          .join('')}
      </div>
    </div>

    ${
      filtered.length === 0
        ? `
      <div class="empty-state">
        <span class="empty-state-tape">/// SIN MOVIMIENTOS ${state.financeFilter !== 'all' || q ? 'CON ESTE FILTRO' : 'TODAVÍA'} ///</span>
        <p class="t-muted" style="margin:0; max-width:440px;">
          Registra tus ingresos y pagos en dólares ($), USDT o bolívares (Bs) para conocer siempre tu capital real disponible.
        </p>
        <div style="display:flex; gap:10px; flex-wrap:wrap; justify-content:center; margin-top:6px;">
          <button type="button" class="btn btn-primary" id="emptyNewIncomeBtn">+ Registrar Ingreso</button>
          <button type="button" class="btn" id="emptyNewPaymentBtn">− Registrar Pago</button>
        </div>
      </div>
    `
        : `
      <div class="finance-list">
        ${filtered
          .map((item) => {
            const isOut = item.type === 'pago';
            const curSymbol = financeCurrencyPrefix(item.currency);
            return `
              <article class="finance-row">
                <div class="finance-row-left">
                  <div class="finance-row-head">
                    <span class="status-chip" data-status="${isOut ? 'pago' : 'ingreso'}">${isOut ? '− PAGO' : '+ INGRESO'}</span>
                    ${state.financeScope === 'combined' ? `<span class="code-badge">${item._space === 'ot' ? 'OT' : 'TOTEM'}</span>` : ''}
                    <span class="t-mono t-muted">${esc(formatDateShort(item.date))}</span>
                  </div>
                  <p class="finance-concept">${esc(item.concept)}</p>
                  <div class="item-specs">
                    ${item.category ? `<span class="spec-tag">${esc(item.category)}</span>` : ''}
                    ${item.method ? `<span class="spec-tag">${esc(item.method)}</span>` : ''}
                  </div>
                  ${item.notes ? `<span class="t-muted" style="font-size:0.82rem;">${esc(item.notes)}</span>` : ''}
                </div>
                <div class="finance-row-right">
                  <span class="finance-amount ${isOut ? 'is-out' : 'is-in'}">
                    ${isOut ? '−' : '+'}${esc(formatMoney(item.amount, curSymbol))}
                  </span>
                  <button type="button" class="btn btn-sm" data-edit-fin="${esc(item.id)}" data-fin-space="${esc(item._space)}">Editar</button>
                  <button type="button" class="btn btn-sm btn-danger" data-delete-fin="${esc(item.id)}" data-fin-space="${esc(item._space)}" aria-label="Eliminar movimiento">✕</button>
                </div>
              </article>
            `;
          })
          .join('')}
      </div>
    `
    }
  `;

  container.querySelector('#newIncomeBtn')?.addEventListener('click', () => openFinanceModal(null, 'ingreso'));
  container.querySelector('#newPaymentBtn')?.addEventListener('click', () => openFinanceModal(null, 'pago'));
  container.querySelector('#emptyNewIncomeBtn')?.addEventListener('click', () => openFinanceModal(null, 'ingreso'));
  container.querySelector('#emptyNewPaymentBtn')?.addEventListener('click', () => openFinanceModal(null, 'pago'));

  container.querySelectorAll('[data-fin-scope]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.financeScope = btn.dataset.finScope;
      renderFinances(container);
    });
  });

  container.querySelectorAll('[data-fin-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.financeFilter = btn.dataset.finFilter;
      renderFinances(container);
    });
  });

  const searchInput = container.querySelector('#financeSearchInput');
  searchInput?.addEventListener('input', (e) => {
    state.financeSearch = e.target.value;
    renderFinances(container);
    const next = container.querySelector('#financeSearchInput');
    if (next) {
      next.focus();
      next.setSelectionRange(next.value.length, next.value.length);
    }
  });

  container.querySelector('#saveRateBtn')?.addEventListener('click', async () => {
    const val = parseFloat(document.getElementById('exchangeRateInput').value) || 0;
    state.settings.exchangeRate = val > 0 ? val : '';
    await setSetting('exchangeRate', state.settings.exchangeRate);
    renderFinances(container);
    showToast(val > 0 ? `Tasa actualizada a ${val} Bs/$.` : 'Tasa de referencia borrada.');
  });

  container.querySelectorAll('[data-edit-fin]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const spId = btn.dataset.finSpace || state.space;
      const entry = (state.data[spId].finances || []).find((x) => x.id === btn.dataset.editFin);
      if (entry) openFinanceModal(entry, entry.type, spId);
    });
  });

  container.querySelectorAll('[data-delete-fin]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const spId = btn.dataset.finSpace || state.space;
      const entry = (state.data[spId].finances || []).find((x) => x.id === btn.dataset.deleteFin);
      if (entry) requestDeleteFinance(entry, spId);
    });
  });
}

function openFinanceModal(entry = null, defaultType = 'ingreso', targetSpace = state.space) {
  const dialog = document.getElementById('financeDialog');
  const meta = SPACE_META[targetSpace];
  const type = entry ? entry.type : defaultType;
  document.getElementById('financeDialogTitle').textContent = entry
    ? `Editar Movimiento — ${meta.name}`
    : `${type === 'pago' ? 'Registrar Pago' : 'Registrar Ingreso'} — ${meta.name}`;
  document.getElementById('financeEditId').value = entry ? entry.id : '';
  document.getElementById('financeEditSpace').value = targetSpace;
  document.getElementById('financeType').value = type;
  document.getElementById('financeCurrency').value = entry ? entry.currency || 'USD' : 'USD';
  document.getElementById('financeAmount').value = entry ? entry.amount : '';
  document.getElementById('financeDate').value = entry ? entry.date : new Date().toISOString().slice(0, 10);
  document.getElementById('financeConcept').value = entry ? entry.concept || '' : '';
  document.getElementById('financeCategory').value =
    entry ? entry.category || 'Otro' : type === 'pago' ? 'Materiales / Telas' : 'Venta / Pedido';
  document.getElementById('financeMethod').value = entry ? entry.method || 'Pago Móvil' : 'Pago Móvil';
  document.getElementById('financeNotes').value = entry ? entry.notes || '' : '';
  dialog.showModal();
}

document.getElementById('financeForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const editId = document.getElementById('financeEditId').value;
  const targetSpace = document.getElementById('financeEditSpace').value || state.space;
  const sp = state.data[targetSpace];
  sp.finances = sp.finances || [];

  const amount = parseFloat(document.getElementById('financeAmount').value);
  const concept = document.getElementById('financeConcept').value.trim();
  if (!concept || !(amount > 0)) return;

  const rawCurrency = document.getElementById('financeCurrency').value;
  const currency = rawCurrency === 'VES' || rawCurrency === 'USDT' ? rawCurrency : 'USD';

  const payload = {
    type: document.getElementById('financeType').value === 'pago' ? 'pago' : 'ingreso',
    currency,
    amount,
    date: document.getElementById('financeDate').value || new Date().toISOString().slice(0, 10),
    concept,
    category: document.getElementById('financeCategory').value,
    method: document.getElementById('financeMethod').value,
    notes: document.getElementById('financeNotes').value.trim(),
    updatedAt: new Date().toISOString()
  };

  if (editId) {
    const existing = sp.finances.find((f) => f.id === editId);
    if (existing) Object.assign(existing, payload);
    showToast('Movimiento actualizado.');
  } else {
    sp.finances.unshift({
      id: generateId('fin'),
      createdAt: new Date().toISOString(),
      ...payload
    });
    showToast(payload.type === 'pago' ? 'Pago registrado.' : 'Ingreso registrado.');
  }

  document.getElementById('financeDialog').close();
  state.data[targetSpace] = await saveSpaceData(targetSpace, sp);
  updateHeaderCounts();
  if (drive.isConfigured()) {
    pushSpaceToDrive(targetSpace);
  }
  renderAll();
});

function requestDeleteFinance(entry, targetSpace) {
  state.pendingDelete = { type: 'finance', entry, targetSpace };
  const curSymbol = financeCurrencyPrefix(entry.currency);
  document.getElementById('confirmDeleteTitle').textContent = 'Eliminar Movimiento';
  document.getElementById('confirmDeleteText').textContent =
    `¿Seguro que deseas eliminar "${entry.concept}" (${formatMoney(entry.amount, curSymbol)})?`;
  document.getElementById('deleteDriveOptionWrap').hidden = true;
  document.getElementById('confirmDeleteDialog').showModal();
}

/* ==========================================================================
   VISTA 4: STOCK / INVENTARIO
   ========================================================================== */
function getStockStatus(item) {
  const qty = Number(item.qty) || 0;
  const minQty = Number(item.minQty) || 0;
  if (qty <= 0) return { id: 'agotado', label: 'AGOTADO' };
  if (minQty > 0 && qty <= minQty) return { id: 'stock_bajo', label: 'STOCK BAJO' };
  return { id: 'disponible', label: 'DISPONIBLE' };
}

function renderStock(container) {
  const meta = SPACE_META[state.space];
  const sp = currentSpaceData();
  const items = sp.stock || [];

  const totalUnits = items.reduce((acc, it) => acc + (Number(it.qty) || 0), 0);
  const lowOrEmptyCount = items.filter((it) => {
    const st = getStockStatus(it);
    return st.id === 'agotado' || st.id === 'stock_bajo';
  }).length;
  const estimatedValue = items.reduce((acc, it) => {
    const unitVal = Number(it.cost) > 0 ? Number(it.cost) : Number(it.price) || 0;
    return acc + (Number(it.qty) || 0) * unitVal;
  }, 0);

  const q = state.stockSearch.trim().toLowerCase();
  const filtered = items.filter((it) => {
    if (state.stockCategory !== 'all' && it.category !== state.stockCategory) return false;
    if (!q) return true;
    return (
      (it.name || '').toLowerCase().includes(q) ||
      (it.category || '').toLowerCase().includes(q) ||
      (it.variant || '').toLowerCase().includes(q) ||
      (it.location || '').toLowerCase().includes(q) ||
      (it.notes || '').toLowerCase().includes(q)
    );
  });

  container.innerHTML = `
    <section class="section-hero">
      <div class="section-hero-title">
        <span class="hero-kicker">
          <svg class="reg-mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
            <circle cx="12" cy="12" r="6"></circle><path d="M12 2v20M2 12h20"></path>
          </svg>
          <span>${esc(meta.name)} /// INVENTARIO</span>
        </span>
        <h1>Stock ${esc(meta.name)}</h1>
      </div>
      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        <button type="button" class="btn btn-primary" id="newStockBtn">+ Nuevo Artículo</button>
      </div>
    </section>

    <div class="stats-strip">
      <div class="stat-cell">
        <div class="stat-label">Artículos</div>
        <div class="stat-value">${items.length}</div>
      </div>
      <div class="stat-cell">
        <div class="stat-label">Unidades Totales</div>
        <div class="stat-value">${totalUnits}</div>
      </div>
      <div class="stat-cell">
        <div class="stat-label">Stock Bajo / Agotado</div>
        <div class="stat-value ${lowOrEmptyCount > 0 ? 't-accent' : ''}">${lowOrEmptyCount}</div>
      </div>
      <div class="stat-cell">
        <div class="stat-label">Valor Estimado</div>
        <div class="stat-value">${esc(formatMoney(estimatedValue, '$'))}</div>
      </div>
    </div>

    <div class="toolbar">
      <div class="search-box">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <circle cx="11" cy="11" r="8"></circle><path d="m21 21-4.3-4.3"></path>
        </svg>
        <input type="search" id="stockSearchInput" value="${esc(state.stockSearch)}" placeholder="Buscar por nombre, talla, variante, ubicación...">
      </div>
      <div class="filter-pills" role="group" aria-label="Filtrar por categoría de stock">
        <button type="button" class="filter-pill" data-stock-cat="all" aria-pressed="${state.stockCategory === 'all'}">Todos</button>
        ${STOCK_CATEGORIES.map(
          (cat) => `
          <button type="button" class="filter-pill" data-stock-cat="${esc(cat)}" aria-pressed="${state.stockCategory === cat}">${esc(cat)}</button>
        `
        ).join('')}
      </div>
    </div>

    ${
      filtered.length === 0
        ? `
      <div class="empty-state">
        <div class="empty-state-tape">/// SIN ARTÍCULOS EN STOCK ///</div>
        <p class="t-muted" style="max-width:420px; margin:0 auto 18px;">
          ${items.length === 0 ? `Registra tu inventario de ${esc(meta.name)} en Prendas, Otros, Insumos o Valor agregado.` : 'No hay artículos que coincidan con el filtro actual.'}
        </p>
        <button type="button" class="btn btn-primary" id="emptyNewStockBtn">+ Agregar Artículo al Stock</button>
      </div>
    `
        : `
      <div class="stock-grid">
        ${filtered
          .map((item) => {
            const st = getStockStatus(item);
            const qty = Number(item.qty) || 0;
            const unit = item.unit || 'uds';
            return `
          <article class="stock-card">
            <div class="stock-card-top">
              <span class="code-badge">${esc(item.category || 'Otros')}</span>
              <span class="status-chip" data-status="${st.id}">${st.label}</span>
            </div>
            <h2 class="stock-card-title">${esc(item.name)}</h2>
            <div class="item-specs">
              ${item.variant ? `<span class="spec-tag">${esc(item.variant)}</span>` : ''}
              ${item.location ? `<span class="spec-tag">${esc(item.location)}</span>` : ''}
              ${Number(item.minQty) > 0 ? `<span class="spec-tag">Mín: ${esc(item.minQty)} ${esc(unit)}</span>` : ''}
              ${Number(item.cost) > 0 ? `<span class="spec-tag">Costo: ${esc(formatMoney(item.cost, '$'))}</span>` : ''}
              ${Number(item.price) > 0 ? `<span class="spec-tag">Ref: ${esc(formatMoney(item.price, '$'))}</span>` : ''}
            </div>
            ${item.notes ? `<p class="t-muted" style="margin:0; font-size:0.84rem;">${esc(item.notes)}</p>` : ''}
            <div class="stock-card-foot">
              <div class="stock-qty-bar" aria-label="Ajustar cantidad de ${esc(item.name)}">
                <button type="button" class="stock-qty-btn" data-stock-dec="${esc(item.id)}" aria-label="Restar 1" title="Restar 1">−</button>
                <span class="stock-qty-val">${qty} ${esc(unit)}</span>
                <button type="button" class="stock-qty-btn" data-stock-inc="${esc(item.id)}" aria-label="Sumar 1" title="Sumar 1">+</button>
              </div>
              <div style="display:flex; gap:6px;">
                <button type="button" class="btn btn-sm" data-edit-stock="${esc(item.id)}">Editar</button>
                <button type="button" class="btn btn-sm btn-ghost" data-delete-stock="${esc(item.id)}" aria-label="Eliminar ${esc(item.name)}" title="Eliminar">✕</button>
              </div>
            </div>
          </article>
        `;
          })
          .join('')}
      </div>
    `
    }
  `;

  container.querySelector('#newStockBtn')?.addEventListener('click', () => openStockModal(null));
  container.querySelector('#emptyNewStockBtn')?.addEventListener('click', () => openStockModal(null));

  container.querySelectorAll('[data-stock-cat]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.stockCategory = btn.dataset.stockCat;
      renderStock(container);
    });
  });

  const searchInput = container.querySelector('#stockSearchInput');
  searchInput?.addEventListener('input', (e) => {
    state.stockSearch = e.target.value;
    renderStock(container);
    const next = container.querySelector('#stockSearchInput');
    if (next) {
      next.focus();
      next.setSelectionRange(next.value.length, next.value.length);
    }
  });

  container.querySelectorAll('[data-stock-dec]').forEach((btn) => {
    btn.addEventListener('click', () => adjustStockQty(btn.dataset.stockDec, -1));
  });

  container.querySelectorAll('[data-stock-inc]').forEach((btn) => {
    btn.addEventListener('click', () => adjustStockQty(btn.dataset.stockInc, 1));
  });

  container.querySelectorAll('[data-edit-stock]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = (currentSpaceData().stock || []).find((x) => x.id === btn.dataset.editStock);
      if (item) openStockModal(item);
    });
  });

  container.querySelectorAll('[data-delete-stock]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = (currentSpaceData().stock || []).find((x) => x.id === btn.dataset.deleteStock);
      if (item) requestDeleteStock(item);
    });
  });
}

function openStockModal(item = null) {
  const dialog = document.getElementById('stockDialog');
  const meta = SPACE_META[state.space];
  document.getElementById('stockDialogTitle').textContent = item
    ? `Editar Artículo — ${meta.name}`
    : `Nuevo Artículo de Stock — ${meta.name}`;
  document.getElementById('stockEditId').value = item ? item.id : '';
  document.getElementById('stockName').value = item ? item.name || '' : '';
  document.getElementById('stockCategory').value =
    item && STOCK_CATEGORIES.includes(item.category) ? item.category : 'Prendas';
  document.getElementById('stockVariant').value = item ? item.variant || '' : '';
  document.getElementById('stockLocation').value = item ? item.location || '' : '';
  document.getElementById('stockQty').value = item ? Number(item.qty) || 0 : 0;
  document.getElementById('stockUnit').value = item ? item.unit || 'uds' : 'uds';
  document.getElementById('stockMinQty').value = item ? Number(item.minQty) || 0 : 0;
  document.getElementById('stockCost').value = item && Number(item.cost) > 0 ? item.cost : '';
  document.getElementById('stockPrice').value = item && Number(item.price) > 0 ? item.price : '';
  document.getElementById('stockNotes').value = item ? item.notes || '' : '';
  dialog.showModal();
}

document.getElementById('stockForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const sp = currentSpaceData();
  sp.stock = sp.stock || [];
  const editId = document.getElementById('stockEditId').value;

  const name = document.getElementById('stockName').value.trim();
  if (!name) return;

  const rawCategory = document.getElementById('stockCategory').value;
  const category = STOCK_CATEGORIES.includes(rawCategory) ? rawCategory : 'Otros';

  const payload = {
    name,
    category,
    variant: document.getElementById('stockVariant').value.trim(),
    location: document.getElementById('stockLocation').value.trim(),
    qty: Math.max(0, Number(document.getElementById('stockQty').value) || 0),
    unit: document.getElementById('stockUnit').value || 'uds',
    minQty: Math.max(0, Number(document.getElementById('stockMinQty').value) || 0),
    cost: Math.max(0, parseFloat(document.getElementById('stockCost').value) || 0),
    price: Math.max(0, parseFloat(document.getElementById('stockPrice').value) || 0),
    notes: document.getElementById('stockNotes').value.trim(),
    updatedAt: new Date().toISOString()
  };

  if (editId) {
    const existing = sp.stock.find((it) => it.id === editId);
    if (existing) Object.assign(existing, payload);
    showToast('Artículo de stock actualizado.');
  } else {
    sp.stock.unshift({
      id: generateId('stk'),
      createdAt: new Date().toISOString(),
      ...payload
    });
    showToast('Artículo agregado al stock.');
  }

  document.getElementById('stockDialog').close();
  await persistCurrentSpace(true);
  renderAll();
});

async function adjustStockQty(itemId, delta) {
  const sp = currentSpaceData();
  const item = (sp.stock || []).find((it) => it.id === itemId);
  if (!item) return;
  const nextQty = Math.max(0, (Number(item.qty) || 0) + delta);
  if (nextQty === (Number(item.qty) || 0)) return;
  item.qty = nextQty;
  item.updatedAt = new Date().toISOString();
  await persistCurrentSpace(true);
  renderAll();
}

function requestDeleteStock(item) {
  state.pendingDelete = { type: 'stock', item };
  document.getElementById('confirmDeleteTitle').textContent = 'Eliminar de Stock';
  document.getElementById('confirmDeleteText').textContent =
    `¿Seguro que deseas eliminar "${item.name}" (${item.category}) del inventario?`;
  document.getElementById('deleteDriveOptionWrap').hidden = true;
  document.getElementById('confirmDeleteDialog').showModal();
}

/* ==========================================================================
   VISTA 5: DRIVE Y AJUSTES
   ========================================================================== */
function renderSettings(container) {
  const storedTheme = getStoredTheme(); // 'dark' | 'light' | null
  const driveUrl = state.settings.driveUrl || '';
  const driveSecret = state.settings.driveSecret || '';
  const lastSync = state.settings.lastSync ? new Date(state.settings.lastSync).toLocaleString('es-VE') : 'Nunca';
  const storageInfo =
    state.settings.storageUsedMB != null
      ? `${state.settings.storageUsedMB} MB usados de ${state.settings.storageLimitMB} MB`
      : 'Conecta Drive para ver tu espacio disponible';

  container.innerHTML = `
    <section class="section-hero">
      <div class="section-hero-title">
        <span class="hero-kicker">
          <svg class="reg-mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
            <circle cx="12" cy="12" r="6"></circle><path d="M12 2v20M2 12h20"></path>
          </svg>
          <span>NUBE PERSONAL + PREFERENCIAS</span>
        </span>
        <h1>Google Drive y Ajustes</h1>
      </div>
      <button type="button" class="btn btn-primary" id="manualSyncNowBtn">↻ Sincronizar Ahora</button>
    </section>

    <div class="settings-grid">
      <!-- Panel 1: Conexión con Google Drive -->
      <section class="panel">
        <h2 class="panel-title">
          <span>Sincronización Google Drive</span>
          <span class="status-chip" data-status="${drive.isConfigured() ? 'listo' : 'pendiente'}">
            ${drive.isConfigured() ? 'CONECTADO' : 'PENDIENTE'}
          </span>
        </h2>
        <p class="t-muted" style="margin:0; font-size:0.88rem;">
          Guarda todos los pedidos, cotizaciones e imágenes de <strong>TOTEM</strong> y <strong>OT</strong> directo en tu carpeta de Google Drive. Cuando borras un pedido, sus imágenes también se borran de Drive.
        </p>

        <form id="driveConfigForm" class="form-stack">
          <div class="field">
            <label for="driveUrlInput">URL de la Aplicación Web (Google Apps Script)</label>
            <input type="url" id="driveUrlInput" value="${esc(driveUrl)}" placeholder="https://script.google.com/macros/s/.../exec" required>
          </div>
          <div class="field">
            <label for="driveSecretInput">PIN de Seguridad (Opcional — debe coincidir con el script)</label>
            <input type="password" id="driveSecretInput" value="${esc(driveSecret)}" placeholder="Déjalo vacío si no pusiste PIN">
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button type="submit" class="btn btn-primary">Guardar y Probar Conexión</button>
            ${
              drive.isConfigured()
                ? `<button type="button" class="btn btn-invert" id="copyQuickLinkBtn" title="Copia un enlace para conectar tu otro dispositivo con 1 toque">Copiar Enlace Rápido (Otro Dispositivo)</button>`
                : ''
            }
            ${
              state.settings.folderUrl
                ? `<a class="btn" href="${esc(state.settings.folderUrl)}" target="_blank" rel="noopener">Abrir Carpeta Drive ↗</a>`
                : ''
            }
          </div>
        </form>

        <div class="detail-info-grid" style="margin-top:4px;">
          <div class="info-block">
            <label>Última Sincronización</label>
            <span class="t-mono">${esc(lastSync)}</span>
          </div>
          <div class="info-block">
            <label>Espacio en Drive</label>
            <span class="t-mono">${esc(storageInfo)}</span>
          </div>
        </div>
      </section>

      <!-- Panel 2: Guía rápida de 4 pasos para activar Drive -->
      <section class="panel">
        <h2 class="panel-title">Conectar tu Drive en 2 Minutos</h2>
        <ol class="steps-list">
          <li>Toca <strong>"Copiar Código para Drive"</strong> abajo. Ya viene configurado con tu carpeta oficial <code>TOTEM</code>.</li>
          <li>Abre <a href="https://script.google.com" target="_blank" rel="noopener">script.google.com ↗</a> con tu cuenta de Google y crea un <strong>Nuevo proyecto</strong>.</li>
          <li>Borra lo que aparece, pega el código y pulsa <strong>Implementar → Nueva implementación → Aplicación web</strong>.</li>
          <li>Selecciona <strong>Ejecutar como: Yo</strong> y <strong>Quién tiene acceso: Cualquier usuario</strong>. Copia la URL resultante y pégala a la izquierda (en tu teléfono y tu PC).</li>
        </ol>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <button type="button" class="btn btn-invert" id="copyScriptBtn">Copiar Código para Drive</button>
          <a href="https://script.google.com" target="_blank" rel="noopener" class="btn">Abrir script.google.com ↗</a>
        </div>
      </section>

      <!-- Panel 3: Apariencia (Modo Oscuro / Claro / Sistema) -->
      <section class="panel">
        <h2 class="panel-title">Apariencia del Sistema</h2>
        <p class="t-muted" style="margin:0; font-size:0.88rem;">
          Paleta oficial <strong>Concreto + Señal</strong>: Asfalto (#131211) en modo oscuro y Hueso (#ECE6DA) en modo claro.
        </p>
        <div class="theme-segmented" role="group" aria-label="Seleccionar tema">
          <button type="button" class="theme-opt" data-set-theme="dark" aria-pressed="${storedTheme === 'dark'}">Oscuro</button>
          <button type="button" class="theme-opt" data-set-theme="light" aria-pressed="${storedTheme === 'light'}">Claro</button>
          <button type="button" class="theme-opt" data-set-theme="system" aria-pressed="${!storedTheme}">Sistema</button>
        </div>
      </section>

      <!-- Panel 4: Respaldo Manual (Exportar / Importar) -->
      <section class="panel">
        <h2 class="panel-title">Respaldo Local (JSON)</h2>
        <p class="t-muted" style="margin:0; font-size:0.88rem;">
          Descarga una copia completa de los pedidos y cotizaciones de TOTEM y OT, o restaura un archivo previo.
        </p>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <button type="button" class="btn" id="exportJsonBtn">Exportar Respaldo</button>
          <label class="btn" for="importJsonInput" style="cursor:pointer;">
            Importar Respaldo
            <input type="file" id="importJsonInput" accept="application/json" hidden>
          </label>
        </div>
      </section>
    </div>
  `;

  container.querySelector('#manualSyncNowBtn')?.addEventListener('click', () => syncBidirectional(false));

  container.querySelector('#copyScriptBtn')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(APPS_SCRIPT_CODE);
      showToast('Código copiado. Pégalo en script.google.com.');
    } catch {
      showToast('No se pudo copiar al portapapeles.');
    }
  });

  container.querySelector('#copyQuickLinkBtn')?.addEventListener('click', async () => {
    try {
      const payload = JSON.stringify({
        u: state.settings.driveUrl || '',
        s: state.settings.driveSecret || ''
      });
      const encoded = btoa(unescape(encodeURIComponent(payload)));
      const base = `${window.location.origin}${window.location.pathname}`;
      const quickUrl = `${base}#connect=${encoded}`;
      await navigator.clipboard.writeText(quickUrl);
      showToast('Enlace rápido copiado. Ábrelo en tu otro teléfono o PC para conectar en 1 toque.');
    } catch {
      showToast('No se pudo copiar el enlace rápido.');
    }
  });

  container.querySelector('#driveConfigForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const url = document.getElementById('driveUrlInput').value.trim();
    const secret = document.getElementById('driveSecretInput').value.trim();
    drive.configure(url, secret);
    if (!drive.isConfigured()) {
      showToast('La URL debe empezar por https://script.google.com/macros/s/...');
      return;
    }
    updateSyncIndicator('syncing', 'PROBANDO...');
    try {
      const res = await drive.ping();
      state.settings.driveUrl = url;
      state.settings.driveSecret = secret;
      state.settings.folderUrl = res.folderUrl || '';
      state.settings.storageUsedMB = res.storageUsedMB;
      state.settings.storageLimitMB = res.storageLimitMB;
      await setSetting('driveUrl', url);
      await setSetting('driveSecret', secret);
      await setSetting('folderUrl', res.folderUrl || '');
      await setSetting('storageUsedMB', res.storageUsedMB);
      await setSetting('storageLimitMB', res.storageLimitMB);
      showToast('¡Google Drive conectado! Sincronizando datos...');
      await syncBidirectional(false);
    } catch (err) {
      updateSyncIndicator('error');
      showToast(`Error de conexión: ${err.message}`);
    }
  });

  container.querySelectorAll('[data-set-theme]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const val = btn.dataset.setTheme;
      applyTheme(val === 'system' ? null : val);
    });
  });

  container.querySelector('#exportJsonBtn')?.addEventListener('click', () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      totem: state.data.totem,
      ot: state.data.ot
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `TOTEM_OT_RESPALDO_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('Respaldo JSON descargado.');
  });

  container.querySelector('#importJsonInput')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (parsed.totem) {
        state.data.totem = await saveSpaceData('totem', {
          ...createEmptySpace('totem'),
          ...parsed.totem,
          orders: Array.isArray(parsed.totem.orders) ? parsed.totem.orders : [],
          quotes: Array.isArray(parsed.totem.quotes) ? parsed.totem.quotes : [],
          finances: Array.isArray(parsed.totem.finances) ? parsed.totem.finances : [],
          stock: Array.isArray(parsed.totem.stock) ? parsed.totem.stock : [],
          id: 'totem'
        });
      }
      if (parsed.ot) {
        state.data.ot = await saveSpaceData('ot', {
          ...createEmptySpace('ot'),
          ...parsed.ot,
          orders: Array.isArray(parsed.ot.orders) ? parsed.ot.orders : [],
          quotes: Array.isArray(parsed.ot.quotes) ? parsed.ot.quotes : [],
          finances: Array.isArray(parsed.ot.finances) ? parsed.ot.finances : [],
          stock: Array.isArray(parsed.ot.stock) ? parsed.ot.stock : [],
          id: 'ot'
        });
      }
      renderAll();
      showToast('Respaldo importado correctamente.');
      if (drive.isConfigured()) {
        await pushSpaceToDrive('totem');
        await pushSpaceToDrive('ot');
      }
    } catch {
      showToast('Archivo JSON inválido.');
    }
    e.target.value = '';
  });
}

/* ==========================================================================
   MODALES: CREAR / EDITAR PEDIDO
   ========================================================================== */
function openOrderModal(order = null) {
  const dialog = document.getElementById('orderDialog');
  const meta = SPACE_META[state.space];
  document.getElementById('orderDialogTitle').textContent = order ? `Editar ${order.code}` : `Nuevo Pedido — ${meta.name}`;
  document.getElementById('orderEditId').value = order ? order.id : '';
  document.getElementById('orderClient').value = order ? order.client : '';
  document.getElementById('orderPhone').value = order ? order.phone || '' : '';
  document.getElementById('orderDueDate').value = order ? order.dueDate || '' : '';
  document.getElementById('orderNotes').value = order ? order.notes || '' : '';
  dialog.showModal();
}

document.getElementById('orderForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const sp = currentSpaceData();
  const meta = SPACE_META[state.space];
  const editId = document.getElementById('orderEditId').value;
  const client = document.getElementById('orderClient').value.trim();
  if (!client) return;

  const phone = document.getElementById('orderPhone').value.trim();
  const dueDate = document.getElementById('orderDueDate').value;
  const notes = document.getElementById('orderNotes').value.trim();

  if (editId) {
    const existing = sp.orders.find((o) => o.id === editId);
    if (existing) {
      existing.client = client;
      existing.phone = phone;
      existing.dueDate = dueDate;
      existing.notes = notes;
      existing.updatedAt = new Date().toISOString();
    }
    showToast(`Pedido "${client}" actualizado.`);
  } else {
    const num = sp.nextOrderNum || sp.orders.length + 1;
    sp.nextOrderNum = num + 1;
    const newOrder = {
      id: generateId(state.space),
      code: `${meta.orderPrefix}-${String(num).padStart(3, '0')}`,
      client,
      phone,
      dueDate,
      notes,
      items: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    sp.orders.unshift(newOrder);
    state.selectedOrderId = newOrder.id;
    showToast(`Pedido ${newOrder.code} creado. Ahora agrega sus artículos.`);
  }

  document.getElementById('orderDialog').close();
  await persistCurrentSpace(true);
  renderAll();
});

/* ==========================================================================
   MODALES: CREAR / EDITAR ARTÍCULO + IMÁGENES + ENLACES
   ========================================================================== */
async function openItemModal(item = null) {
  const dialog = document.getElementById('itemDialog');
  document.getElementById('itemDialogTitle').textContent = item ? 'Editar Artículo' : 'Agregar Artículo';
  document.getElementById('itemEditId').value = item ? item.id : '';
  document.getElementById('itemName').value = item ? item.name : '';
  document.getElementById('itemSize').value = item ? item.size || 'M' : 'M';
  document.getElementById('itemQty').value = item ? item.qty || 1 : 1;
  document.getElementById('itemPrice').value = item && item.price ? item.price : '';
  document.getElementById('itemColor').value = item ? item.color || '' : '';
  document.getElementById('itemTechnique').value = item ? item.technique || '' : '';
  document.getElementById('itemStatus').value = item ? item.status || 'pendiente' : 'pendiente';
  document.getElementById('itemNotes').value = item ? item.notes || '' : '';
  document.getElementById('itemNewLinkInput').value = '';

  state.itemDraftLinks = [...(item?.links || [])];
  state.itemDraftImages = [];
  for (const img of item?.images || []) {
    const previewUrl = await resolveImageSrc(img);
    state.itemDraftImages.push({ ...img, previewUrl });
  }

  renderItemDraftMedia();
  dialog.showModal();
}

function renderItemDraftMedia() {
  const thumbsEl = document.getElementById('itemThumbsPreview');
  thumbsEl.innerHTML = state.itemDraftImages
    .map(
      (img, idx) => `
      <div class="editable-thumb">
        <img src="${esc(img.previewUrl || img.thumbUrl || '')}" alt="Referencia ${idx + 1}">
        <button type="button" class="thumb-remove-btn" data-remove-draft-img="${idx}" aria-label="Quitar imagen">✕</button>
      </div>
    `
    )
    .join('');

  thumbsEl.querySelectorAll('[data-remove-draft-img]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.removeDraftImg);
      state.itemDraftImages.splice(idx, 1);
      renderItemDraftMedia();
    });
  });

  const linksEl = document.getElementById('itemLinksPreview');
  linksEl.innerHTML = state.itemDraftLinks
    .map(
      (url, idx) => `
      <span class="ref-link-pill">
        <span>${esc(url.replace(/^https?:\/\//, ''))}</span>
        <button type="button" class="toast-close" data-remove-draft-link="${idx}" aria-label="Quitar enlace" style="padding:0 2px;">✕</button>
      </span>
    `
    )
    .join('');

  linksEl.querySelectorAll('[data-remove-draft-link]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.itemDraftLinks.splice(Number(btn.dataset.removeDraftLink), 1);
      renderItemDraftMedia();
    });
  });
}

document.getElementById('itemImageInput').addEventListener('change', async (e) => {
  const files = Array.from(e.target.files || []);
  for (const file of files) {
    try {
      const compressed = await compressImage(file);
      const localId = generateId('img');
      await saveLocalMedia(localId, compressed.dataUrl);
      mediaUrlCache.set(localId, compressed.dataUrl);
      state.itemDraftImages.push({
        id: localId,
        localId,
        filename: compressed.filename,
        previewUrl: compressed.dataUrl,
        fileId: null,
        thumbUrl: null,
        viewUrl: null
      });
    } catch (err) {
      showToast(`No se pudo procesar una imagen: ${err.message}`);
    }
  }
  e.target.value = '';
  renderItemDraftMedia();
});

document.getElementById('addLinkBtn').addEventListener('click', () => {
  const input = document.getElementById('itemNewLinkInput');
  let val = input.value.trim();
  if (!val) return;
  if (!/^https?:\/\//i.test(val)) val = 'https://' + val;
  state.itemDraftLinks.push(val);
  input.value = '';
  renderItemDraftMedia();
});

document.getElementById('itemForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const sp = currentSpaceData();
  const order = (sp.orders || []).find((o) => o.id === state.selectedOrderId);
  if (!order) return;

  const saveBtn = document.getElementById('itemSaveBtn');
  saveBtn.disabled = true;
  saveBtn.textContent = 'Guardando...';

  try {
    const editId = document.getElementById('itemEditId').value;
    const name = document.getElementById('itemName').value.trim();
    if (!name) return;

    // Upload any new images to Google Drive if connected
    const finalImages = [];
    for (const img of state.itemDraftImages) {
      const cleanImg = {
        id: img.id,
        localId: img.localId,
        filename: img.filename || 'referencia.jpg',
        fileId: img.fileId || null,
        thumbUrl: img.thumbUrl || null,
        viewUrl: img.viewUrl || null
      };
      if (!cleanImg.fileId && drive.isConfigured() && img.previewUrl) {
        try {
          const uploaded = await drive.uploadImage(state.space, order.id, img.previewUrl, cleanImg.filename, 'image/jpeg');
          cleanImg.fileId = uploaded.fileId;
          cleanImg.thumbUrl = uploaded.thumbUrl;
          cleanImg.viewUrl = uploaded.viewUrl;
        } catch (upErr) {
          console.warn('Upload deferred to next sync:', upErr);
        }
      }
      finalImages.push(cleanImg);
    }

    const itemPayload = {
      id: editId || generateId('art'),
      name,
      size: document.getElementById('itemSize').value,
      qty: Math.max(1, parseInt(document.getElementById('itemQty').value, 10) || 1),
      price: parseFloat(document.getElementById('itemPrice').value) || 0,
      color: document.getElementById('itemColor').value.trim(),
      technique: document.getElementById('itemTechnique').value.trim(),
      status: document.getElementById('itemStatus').value,
      notes: document.getElementById('itemNotes').value.trim(),
      images: finalImages,
      links: [...state.itemDraftLinks]
    };

    order.items = order.items || [];
    if (editId) {
      const idx = order.items.findIndex((i) => i.id === editId);
      if (idx >= 0) order.items[idx] = itemPayload;
    } else {
      order.items.push(itemPayload);
    }
    order.updatedAt = new Date().toISOString();

    document.getElementById('itemDialog').close();
    await persistCurrentSpace(true);
    renderMain();
    showToast(editId ? 'Artículo actualizado.' : 'Artículo agregado al pedido.');
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = 'Guardar Artículo';
  }
});

/* ==========================================================================
   MODALES: CREAR / EDITAR COTIZACIÓN + WHATSAPP + PDF + CONVERTIR A PEDIDO
   ========================================================================== */
function openQuoteModal(quote = null) {
  const dialog = document.getElementById('quoteDialog');
  const meta = SPACE_META[state.space];
  document.getElementById('quoteDialogTitle').textContent = quote ? `Editar ${quote.code}` : `Nueva Cotización — ${meta.name}`;
  document.getElementById('quoteEditId').value = quote ? quote.id : '';
  document.getElementById('quoteClient').value = quote ? quote.client : '';
  document.getElementById('quotePhone').value = quote ? quote.phone || '' : '';
  document.getElementById('quoteStatus').value = quote ? quote.status || 'borrador' : 'borrador';
  document.getElementById('quoteCurrency').value = quote ? quote.currency || '$' : '$';
  document.getElementById('quoteValidUntil').value =
    quote?.validUntil || new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  document.getElementById('quoteDiscount').value = quote ? quote.discount || 0 : 0;
  document.getElementById('quoteExtra').value = quote ? quote.extra || 0 : 0;
  document.getElementById('quoteNotes').value =
    quote?.notes ?? '50% de adelanto para iniciar producción. Entrega estimada en 5 días hábiles.';

  state.quoteDraftLines = quote?.lines?.length
    ? quote.lines.map((l) => ({ ...l }))
    : [{ desc: '', size: 'M', qty: 1, price: '' }];

  renderQuoteLinesEditor();
  dialog.showModal();
}

function renderQuoteLinesEditor() {
  const wrap = document.getElementById('quoteLinesEditor');
  wrap.innerHTML = state.quoteDraftLines
    .map(
      (line, idx) => `
      <div class="quote-line-row" data-ql-idx="${idx}">
        <input class="ql-desc" type="text" data-ql-field="desc" value="${esc(line.desc)}" placeholder="Ej: Franela Oversize 240g + DTF" required>
        <input type="text" data-ql-field="size" value="${esc(line.size || '')}" placeholder="Talla">
        <input type="number" data-ql-field="qty" min="1" value="${esc(line.qty || 1)}" placeholder="Cant.">
        <input type="number" data-ql-field="price" min="0" step="0.01" value="${esc(line.price)}" placeholder="Precio">
        <button type="button" class="btn btn-sm btn-danger" data-remove-ql="${idx}" aria-label="Quitar línea">✕</button>
      </div>
    `
    )
    .join('');

  wrap.querySelectorAll('[data-ql-field]').forEach((input) => {
    input.addEventListener('input', () => {
      const idx = Number(input.closest('[data-ql-idx]').dataset.qlIdx);
      const field = input.dataset.qlField;
      state.quoteDraftLines[idx][field] =
        field === 'qty' || field === 'price' ? (input.value === '' ? '' : Number(input.value)) : input.value;
      updateQuoteLiveTotal();
    });
  });

  wrap.querySelectorAll('[data-remove-ql]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.quoteDraftLines.length <= 1) return;
      state.quoteDraftLines.splice(Number(btn.dataset.removeQl), 1);
      renderQuoteLinesEditor();
    });
  });

  updateQuoteLiveTotal();
}

function updateQuoteLiveTotal() {
  const cur = document.getElementById('quoteCurrency').value || '$';
  const discount = Number(document.getElementById('quoteDiscount').value) || 0;
  const extra = Number(document.getElementById('quoteExtra').value) || 0;
  const totals = getQuoteTotals({ lines: state.quoteDraftLines, discount, extra });
  document.getElementById('quoteLiveTotal').textContent = formatMoney(totals.total, cur);
}

document.getElementById('addQuoteLineBtn').addEventListener('click', () => {
  state.quoteDraftLines.push({ desc: '', size: 'M', qty: 1, price: '' });
  renderQuoteLinesEditor();
});
document.getElementById('quoteDiscount').addEventListener('input', updateQuoteLiveTotal);
document.getElementById('quoteExtra').addEventListener('input', updateQuoteLiveTotal);
document.getElementById('quoteCurrency').addEventListener('change', updateQuoteLiveTotal);

document.getElementById('quoteForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const sp = currentSpaceData();
  const meta = SPACE_META[state.space];
  const editId = document.getElementById('quoteEditId').value;
  const client = document.getElementById('quoteClient').value.trim();
  if (!client) return;

  const cleanLines = state.quoteDraftLines
    .filter((l) => (l.desc || '').trim() !== '')
    .map((l) => ({
      desc: l.desc.trim(),
      size: (l.size || 'M').trim().toUpperCase(),
      qty: Math.max(1, Number(l.qty) || 1),
      price: Math.max(0, Number(l.price) || 0)
    }));

  if (!cleanLines.length) {
    showToast('Agrega al menos un concepto en la cotización.');
    return;
  }

  const payload = {
    client,
    phone: document.getElementById('quotePhone').value.trim(),
    status: document.getElementById('quoteStatus').value,
    currency: document.getElementById('quoteCurrency').value,
    validUntil: document.getElementById('quoteValidUntil').value,
    discount: Number(document.getElementById('quoteDiscount').value) || 0,
    extra: Number(document.getElementById('quoteExtra').value) || 0,
    notes: document.getElementById('quoteNotes').value.trim(),
    lines: cleanLines,
    updatedAt: new Date().toISOString()
  };

  sp.quotes = sp.quotes || [];
  if (editId) {
    const existing = sp.quotes.find((q) => q.id === editId);
    if (existing) Object.assign(existing, payload);
    showToast('Cotización actualizada.');
  } else {
    const num = sp.nextQuoteNum || sp.quotes.length + 1;
    sp.nextQuoteNum = num + 1;
    sp.quotes.unshift({
      id: generateId('cot'),
      code: `${meta.quotePrefix}-${String(num).padStart(3, '0')}`,
      createdAt: new Date().toISOString(),
      ...payload
    });
    showToast('Cotización guardada.');
  }

  document.getElementById('quoteDialog').close();
  await persistCurrentSpace(true);
  renderAll();
});

function buildQuoteWhatsAppText(qt) {
  const meta = SPACE_META[state.space];
  const cur = qt.currency || '$';
  const totals = getQuoteTotals(qt);
  const linesTxt = (qt.lines || [])
    .map((l) => `• ${l.desc} (${l.size || 'N/A'}) ×${l.qty} — ${formatMoney(l.qty * l.price, cur)}`)
    .join('\n');
  return [
    `*${meta.name} — COTIZACIÓN ${qt.code}*`,
    `Cliente: ${qt.client}`,
    qt.validUntil ? `Válida hasta: ${formatDateShort(qt.validUntil)}` : '',
    '',
    linesTxt,
    '',
    totals.discountPct > 0 ? `Descuento (${totals.discountPct}%): -${formatMoney(totals.discountVal, cur)}` : '',
    totals.extra > 0 ? `Extra / Envío: +${formatMoney(totals.extra, cur)}` : '',
    `*TOTAL: ${formatMoney(totals.total, cur)}*`,
    qt.notes ? `\nNotas: ${qt.notes}` : ''
  ]
    .filter(Boolean)
    .join('\n');
}

function printQuote(qt) {
  const meta = SPACE_META[state.space];
  const cur = qt.currency || '$';
  const totals = getQuoteTotals(qt);
  const logoPath = state.space === 'ot' ? './assets/ot-negro.png' : './assets/totem-negro.png';
  const sheet = document.getElementById('printSheet');

  sheet.innerHTML = `
    <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:2px solid #131211; padding-bottom:14px;">
      <div style="display:flex; align-items:center; gap:14px;">
        <img src="${logoPath}" alt="${esc(meta.name)}" style="height:42px; width:auto;">
        <div>
          <div style="font-family:'IBM Plex Mono',monospace; font-size:11px; letter-spacing:2px;">${esc(meta.subTitle)}</div>
          <div style="font-family:'IBM Plex Mono',monospace; font-size:10px; color:#5C5850;">${esc(meta.subDesc)}</div>
        </div>
      </div>
      <div style="text-align:right;">
        <div style="font-family:'Big Shoulders Display',sans-serif; font-size:32px; font-weight:900; line-height:0.9;">COTIZACIÓN</div>
        <div style="font-family:'IBM Plex Mono',monospace; font-size:12px;">${esc(qt.code)}</div>
      </div>
    </div>

    <div style="display:flex; justify-content:space-between; margin-top:16px; font-size:13px;">
      <div>
        <strong>CLIENTE:</strong> ${esc(qt.client)}<br>
        ${qt.phone ? `<strong>TEL:</strong> ${esc(qt.phone)}` : ''}
      </div>
      <div style="text-align:right;">
        <strong>FECHA:</strong> ${esc(formatDateShort(qt.createdAt))}<br>
        <strong>VÁLIDA HASTA:</strong> ${esc(formatDateShort(qt.validUntil))}
      </div>
    </div>

    <table class="print-table">
      <thead>
        <tr>
          <th>Descripción</th>
          <th>Talla / Spec</th>
          <th>Cant.</th>
          <th>Unitario</th>
          <th>Subtotal</th>
        </tr>
      </thead>
      <tbody>
        ${(qt.lines || [])
          .map(
            (l) => `
          <tr>
            <td>${esc(l.desc)}</td>
            <td>${esc(l.size || '-')}</td>
            <td>${esc(l.qty)}</td>
            <td>${esc(formatMoney(l.price, cur))}</td>
            <td><strong>${esc(formatMoney(l.qty * l.price, cur))}</strong></td>
          </tr>
        `
          )
          .join('')}
      </tbody>
    </table>

    <div style="display:flex; justify-content:flex-end;">
      <div style="min-width:240px; border:1px solid #3A3833; padding:12px;">
        <div style="display:flex; justify-content:space-between; margin-bottom:4px;"><span>Subtotal:</span><span>${esc(formatMoney(totals.subtotal, cur))}</span></div>
        ${totals.discountPct > 0 ? `<div style="display:flex; justify-content:space-between; margin-bottom:4px;"><span>Descuento (${totals.discountPct}%):</span><span>-${esc(formatMoney(totals.discountVal, cur))}</span></div>` : ''}
        ${totals.extra > 0 ? `<div style="display:flex; justify-content:space-between; margin-bottom:4px;"><span>Extra / Envío:</span><span>+${esc(formatMoney(totals.extra, cur))}</span></div>` : ''}
        <div style="display:flex; justify-content:space-between; border-top:2px solid #131211; padding-top:8px; margin-top:6px; font-size:18px; font-weight:700;">
          <span>TOTAL</span>
          <span style="color:#B8330F;">${esc(formatMoney(totals.total, cur))}</span>
        </div>
      </div>
    </div>

    ${qt.notes ? `<div style="margin-top:20px; border-top:1px dashed #3A3833; padding-top:10px; font-size:12px;"><strong>CONDICIONES:</strong> ${esc(qt.notes)}</div>` : ''}
  `;

  window.print();
}

async function convertQuoteToOrder(qt) {
  const sp = currentSpaceData();
  const meta = SPACE_META[state.space];
  const num = sp.nextOrderNum || sp.orders.length + 1;
  sp.nextOrderNum = num + 1;

  const newOrder = {
    id: generateId(state.space),
    code: `${meta.orderPrefix}-${String(num).padStart(3, '0')}`,
    client: qt.client,
    phone: qt.phone || '',
    dueDate: '',
    notes: `Generado desde ${qt.code}. ${qt.notes || ''}`.trim(),
    items: (qt.lines || []).map((l) => ({
      id: generateId('art'),
      name: l.desc,
      size: l.size || 'M',
      qty: l.qty || 1,
      price: l.price || 0,
      color: '',
      technique: state.space === 'ot' ? 'DTF / Sublimación' : 'Drop',
      status: 'pendiente',
      notes: '',
      images: [],
      links: []
    })),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  qt.status = 'aprobada';
  sp.orders.unshift(newOrder);
  await persistCurrentSpace(true);
  state.tab = 'orders';
  state.selectedOrderId = newOrder.id;
  renderAll();
  showToast(`Cotización convertida en pedido ${newOrder.code}.`);
}

/* ==========================================================================
   ELIMINACIÓN CON LIMPIEZA AUTOMÁTICA EN GOOGLE DRIVE
   ========================================================================== */
function requestDeleteOrder(order) {
  const allImgs = (order.items || []).flatMap((i) => i.images || []);
  const driveIds = allImgs.map((img) => img.fileId).filter(Boolean);
  const localIds = allImgs.map((img) => img.localId).filter(Boolean);

  state.pendingDelete = { type: 'order', order, driveIds, localIds };
  document.getElementById('confirmDeleteTitle').textContent = `Eliminar ${order.code}`;
  document.getElementById('confirmDeleteText').textContent =
    `¿Seguro que deseas eliminar "${order.client}" y sus ${(order.items || []).length} artículo(s)? Esta acción no se puede deshacer.`;

  const driveWrap = document.getElementById('deleteDriveOptionWrap');
  const note = document.getElementById('deleteDriveCountNote');
  driveWrap.hidden = false;
  document.getElementById('deleteFromDriveCheckbox').checked = true;
  note.textContent = driveIds.length
    ? `Se eliminarán ${driveIds.length} imagen(es) y la carpeta del pedido en tu Google Drive para liberar espacio.`
    : 'También actualizará la base de datos en Google Drive y limpiará la carpeta del pedido si existe.';

  document.getElementById('confirmDeleteDialog').showModal();
}

function requestDeleteItem(order, item) {
  const imgs = item.images || [];
  const driveIds = imgs.map((img) => img.fileId).filter(Boolean);
  const localIds = imgs.map((img) => img.localId).filter(Boolean);

  state.pendingDelete = { type: 'item', order, item, driveIds, localIds };
  document.getElementById('confirmDeleteTitle').textContent = 'Eliminar Artículo';
  document.getElementById('confirmDeleteText').textContent = `¿Eliminar "${item.name}" (${item.size} ×${item.qty}) de este pedido?`;

  const driveWrap = document.getElementById('deleteDriveOptionWrap');
  driveWrap.hidden = driveIds.length === 0;
  document.getElementById('deleteFromDriveCheckbox').checked = true;
  document.getElementById('deleteDriveCountNote').textContent =
    `Se borrarán ${driveIds.length} imagen(es) de referencia de este artículo en Google Drive.`;

  document.getElementById('confirmDeleteDialog').showModal();
}

function requestDeleteQuote(quote) {
  state.pendingDelete = { type: 'quote', quote };
  document.getElementById('confirmDeleteTitle').textContent = `Eliminar ${quote.code}`;
  document.getElementById('confirmDeleteText').textContent = `¿Seguro que deseas eliminar la cotización de "${quote.client}"?`;
  document.getElementById('deleteDriveOptionWrap').hidden = true;
  document.getElementById('confirmDeleteDialog').showModal();
}

document.getElementById('confirmDeleteExecuteBtn').addEventListener('click', async () => {
  const target = state.pendingDelete;
  if (!target) return;
  const deleteFromDrive = document.getElementById('deleteFromDriveCheckbox').checked;
  const sp = currentSpaceData();

  document.getElementById('confirmDeleteDialog').close();

  if (target.type === 'order') {
    sp.orders = sp.orders.filter((o) => o.id !== target.order.id);
    await deleteLocalMedia(target.localIds);
    if (deleteFromDrive && drive.isConfigured()) {
      try {
        await drive.deleteOrderFiles(state.space, target.order.id, target.driveIds);
      } catch (err) {
        console.warn('Drive delete files error:', err);
      }
    }
    state.selectedOrderId = null;
    await persistCurrentSpace(true);
    renderAll();
    showToast(
      deleteFromDrive && drive.isConfigured()
        ? `Pedido ${target.order.code} y sus archivos borrados de Drive.`
        : `Pedido ${target.order.code} eliminado.`
    );
  } else if (target.type === 'item') {
    target.order.items = (target.order.items || []).filter((i) => i.id !== target.item.id);
    await deleteLocalMedia(target.localIds);
    if (deleteFromDrive && drive.isConfigured() && target.driveIds.length) {
      try {
        await drive.deleteOrderFiles(state.space, '', target.driveIds);
      } catch (err) {
        console.warn('Drive delete item files error:', err);
      }
    }
    await persistCurrentSpace(true);
    renderMain();
    showToast('Artículo eliminado.');
  } else if (target.type === 'quote') {
    sp.quotes = sp.quotes.filter((q) => q.id !== target.quote.id);
    await persistCurrentSpace(true);
    renderAll();
    showToast(`Cotización ${target.quote.code} eliminada.`);
  } else if (target.type === 'finance') {
    const finSpace = target.targetSpace || state.space;
    const finData = state.data[finSpace];
    finData.finances = (finData.finances || []).filter((f) => f.id !== target.entry.id);
    state.data[finSpace] = await saveSpaceData(finSpace, finData);
    updateHeaderCounts();
    if (drive.isConfigured()) {
      pushSpaceToDrive(finSpace);
    }
    renderAll();
    showToast('Movimiento eliminado.');
  } else if (target.type === 'stock') {
    sp.stock = (sp.stock || []).filter((s) => s.id !== target.item.id);
    await persistCurrentSpace(true);
    renderAll();
    showToast(`"${target.item.name}" eliminado del stock.`);
  }

  state.pendingDelete = null;
});

/* ==========================================================================
   EJEMPLO OPCIONAL PARA PROBAR LA APP EN 1 CLIC
   ========================================================================== */
async function seedExampleOrder() {
  const sp = currentSpaceData();
  const meta = SPACE_META[state.space];
  const num = sp.nextOrderNum || 1;
  sp.nextOrderNum = num + 1;

  const sample = {
    id: generateId(state.space),
    code: `${meta.orderPrefix}-${String(num).padStart(3, '0')}`,
    client: state.space === 'totem' ? 'Pedido Cliente A — Drop 003' : 'Pedido Cliente A — Taller DTF',
    phone: '+58 412 0000000',
    dueDate: new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10),
    notes: '50% abonado. Entregar con sticker de cierre y etiqueta de cuello OT.',
    items: [
      {
        id: generateId('art'),
        name: 'Franela A — Oversize 240g',
        size: 'S',
        qty: 2,
        price: 25,
        color: 'Asfalto',
        technique: 'DTF Espalda',
        status: 'produccion',
        notes: 'Gráfico apilado al centro + marca de registro abajo a la derecha.',
        images: [],
        links: ['https://drive.google.com/drive/folders/1pn9Us6uuJN9kWKoqucSTfm2KFW3oRgB9']
      },
      {
        id: generateId('art'),
        name: 'Franela B — Boxy Fit',
        size: 'M',
        qty: 3,
        price: 25,
        color: 'Hueso',
        technique: 'DTF Pecho + Espalda',
        status: 'pendiente',
        notes: 'Isotipo OT en nuca.',
        images: [],
        links: []
      }
    ],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  sp.orders.unshift(sample);
  state.selectedOrderId = sample.id;
  await persistCurrentSpace(true);
  renderAll();
  showToast('Pedido de ejemplo cargado. Puedes editarlo o eliminarlo cuando quieras.');
}

/* ==========================================================================
   FALLBACKS MODERN WEB GUIDANCE + INICIALIZACIÓN
   ========================================================================== */
function setupDialogFallbacks() {
  document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById(btn.dataset.closeDialog)?.close();
    });
  });

  // Fallback de light-dismiss para navegadores sin <dialog closedby="any"> (Safari)
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e, dialog); });
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && outside(e, dialog)) dialog.close();
      });
    }
  }
}

async function init() {
  setupDialogFallbacks();

  // Wire space switchers
  document.getElementById('switchTotem').addEventListener('click', () => switchSpace('totem'));
  document.getElementById('switchOt').addEventListener('click', () => switchSpace('ot'));

  // Wire tabs (desktop + mobile)
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Wire header quick actions
  document.getElementById('quickThemeBtn').addEventListener('click', toggleQuickTheme);
  document.getElementById('headerSyncBtn').addEventListener('click', () => syncBidirectional(false));

  // Load local data & settings
  const [totemData, otData, settings] = await Promise.all([
    getSpaceData('totem'),
    getSpaceData('ot'),
    getAllSettings()
  ]);

  state.data.totem = totemData;
  state.data.ot = otData;
  state.settings = settings || {};

  // Auto-conectar dispositivo mediante enlace rápido (#connect=...)
  let connectedViaLink = false;
  if (window.location.hash && window.location.hash.startsWith('#connect=')) {
    try {
      const rawB64 = window.location.hash.slice('#connect='.length);
      const parsed = JSON.parse(decodeURIComponent(escape(atob(rawB64))));
      if (parsed && parsed.u && /^https:\/\/script\.google\.com\/macros\/s\/.+/.test(parsed.u)) {
        state.settings.driveUrl = parsed.u;
        state.settings.driveSecret = parsed.s || '';
        await setSetting('driveUrl', state.settings.driveUrl);
        await setSetting('driveSecret', state.settings.driveSecret);
        connectedViaLink = true;
      }
    } catch (err) {
      console.warn('Invalid quick-connect link:', err);
    }
    history.replaceState(null, '', window.location.pathname + window.location.search);
  }

  if (state.settings.driveUrl) {
    drive.configure(state.settings.driveUrl, state.settings.driveSecret || '');
    updateSyncIndicator('synced');
  } else {
    updateSyncIndicator('local');
  }

  renderAll();

  if (connectedViaLink) {
    showToast('¡Dispositivo conectado automáticamente con Google Drive!');
    syncBidirectional(false);
  } else if (drive.isConfigured()) {
    syncBidirectional(true);
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && drive.isConfigured()) {
      syncBidirectional(true);
    }
  });

  // Register PWA Service Worker
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

init();
