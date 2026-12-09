/**
 * TOTEM // OT — Puente de Sincronización con Google Drive
 * -------------------------------------------------------
 * Pega este código en https://script.google.com (Nuevo proyecto)
 * y despliégalo como "Aplicación web" (Ejecutar como: Yo | Quién tiene acceso: Cualquier usuario).
 *
 * Guarda todos los pedidos, cotizaciones e imágenes de referencia
 * dentro de tu carpeta TOTEM en Google Drive, separando TOTEM y OT.
 * Cuando eliminas un pedido en la app, sus archivos e imágenes se borran
 * de Drive para no llenar tu espacio.
 */

const ROOT_FOLDER_ID = '1pn9Us6uuJN9kWKoqucSTfm2KFW3oRgB9'; // Tu carpeta TOTEM en Drive
const APP_FOLDER_NAME = 'TOTEM_APP_DATA';
const SECRET_PIN = ''; // Opcional: escribe un PIN aquí y pon el mismo en la app (ej: '2026')

function getOrCreateFolder_(parent, name) {
  const it = parent.getFoldersByName(name);
  if (it.hasNext()) return it.next();
  return parent.createFolder(name);
}

function getAppRoot_() {
  let base;
  try {
    base = DriveApp.getFolderById(ROOT_FOLDER_ID);
  } catch (e) {
    base = DriveApp.getRootFolder();
  }
  return getOrCreateFolder_(base, APP_FOLDER_NAME);
}

function getSpaceFolder_(space) {
  const root = getAppRoot_();
  const folderName = space === 'ot' ? 'OT_TALLER' : 'TOTEM_DROPS';
  return getOrCreateFolder_(root, folderName);
}

function readJsonFile_(folder, filename) {
  const it = folder.getFilesByName(filename);
  if (!it.hasNext()) return null;
  const file = it.next();
  try {
    return JSON.parse(file.getBlob().getDataAsString('UTF-8'));
  } catch (e) {
    return null;
  }
}

function writeJsonFile_(folder, filename, dataObj) {
  const jsonStr = JSON.stringify(dataObj, null, 2);
  const it = folder.getFilesByName(filename);
  if (it.hasNext()) {
    const file = it.next();
    file.setContent(jsonStr);
    return file.getId();
  }
  const file = folder.createFile(filename, jsonStr, MimeType.PLAIN_TEXT);
  return file.getId();
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function checkAuth_(payload) {
  if (!SECRET_PIN) return true;
  return String(payload.secret || '') === String(SECRET_PIN);
}

function doGet(e) {
  const action = (e && e.parameter && e.parameter.action) || 'ping';
  if (action === 'ping') {
    const root = getAppRoot_();
    return jsonResponse_({
      ok: true,
      service: 'TOTEM_OT_DRIVE_SYNC',
      folderUrl: root.getUrl(),
      storageUsedMB: Math.round((DriveApp.getStorageUsed() / (1024 * 1024)) * 10) / 10,
      storageLimitMB: Math.round((DriveApp.getStorageLimit() / (1024 * 1024)) * 10) / 10
    });
  }
  return jsonResponse_({ ok: false, error: 'Use POST for data operations' });
}

function doPost(e) {
  try {
    const raw = (e && e.postData && e.postData.contents) || '{}';
    const payload = JSON.parse(raw);

    if (!checkAuth_(payload)) {
      return jsonResponse_({ ok: false, error: 'PIN de seguridad incorrecto.' });
    }

    const action = payload.action;

    if (action === 'ping') {
      const root = getAppRoot_();
      return jsonResponse_({
        ok: true,
        folderUrl: root.getUrl(),
        storageUsedMB: Math.round((DriveApp.getStorageUsed() / (1024 * 1024)) * 10) / 10,
        storageLimitMB: Math.round((DriveApp.getStorageLimit() / (1024 * 1024)) * 10) / 10
      });
    }

    if (action === 'pull') {
      const totemFolder = getSpaceFolder_('totem');
      const otFolder = getSpaceFolder_('ot');
      return jsonResponse_({
        ok: true,
        totem: readJsonFile_(totemFolder, 'totem_db.json'),
        ot: readJsonFile_(otFolder, 'ot_db.json'),
        serverTime: new Date().toISOString()
      });
    }

    if (action === 'push') {
      const space = payload.space === 'ot' ? 'ot' : 'totem';
      const folder = getSpaceFolder_(space);
      const filename = space === 'ot' ? 'ot_db.json' : 'totem_db.json';
      const fileId = writeJsonFile_(folder, filename, payload.data || {});
      return jsonResponse_({
        ok: true,
        space: space,
        fileId: fileId,
        serverTime: new Date().toISOString()
      });
    }

    if (action === 'uploadImage') {
      const space = payload.space === 'ot' ? 'ot' : 'totem';
      const orderId = String(payload.orderId || 'sin-pedido').replace(/[^a-zA-Z0-9_-]/g, '');
      const filename = String(payload.filename || ('ref_' + Date.now() + '.jpg'));
      const mimeType = payload.mimeType || 'image/jpeg';
      const base64Data = String(payload.base64 || '').replace(/^data:[^;]+;base64,/, '');

      const spaceFolder = getSpaceFolder_(space);
      const refsRoot = getOrCreateFolder_(spaceFolder, 'REFERENCIAS');
      const orderFolder = getOrCreateFolder_(refsRoot, orderId);

      const bytes = Utilities.base64Decode(base64Data);
      const blob = Utilities.newBlob(bytes, mimeType, filename);
      const file = orderFolder.createFile(blob);

      try {
        file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
      } catch (shareErr) {
        // Workspace policies may restrict public links; file is still accessible via getImage
      }

      const fileId = file.getId();
      return jsonResponse_({
        ok: true,
        fileId: fileId,
        folderId: orderFolder.getId(),
        thumbUrl: 'https://drive.google.com/thumbnail?id=' + fileId + '&sz=w1200',
        viewUrl: 'https://drive.google.com/file/d/' + fileId + '/view'
      });
    }

    if (action === 'getImage') {
      const file = DriveApp.getFileById(payload.fileId);
      const blob = file.getBlob();
      const base64 = Utilities.base64Encode(blob.getBytes());
      return jsonResponse_({
        ok: true,
        dataUrl: 'data:' + blob.getContentType() + ';base64,' + base64
      });
    }

    if (action === 'deleteFiles') {
      const fileIds = Array.isArray(payload.fileIds) ? payload.fileIds : [];
      const orderId = payload.orderId ? String(payload.orderId).replace(/[^a-zA-Z0-9_-]/g, '') : '';
      const space = payload.space === 'ot' ? 'ot' : 'totem';
      let deletedCount = 0;

      for (let i = 0; i < fileIds.length; i++) {
        try {
          const f = DriveApp.getFileById(fileIds[i]);
          f.setTrashed(true);
          deletedCount++;
        } catch (err) {
          // Already deleted or missing
        }
      }

      // Also remove the order's reference subfolder if requested
      if (orderId) {
        try {
          const spaceFolder = getSpaceFolder_(space);
          const refsIt = spaceFolder.getFoldersByName('REFERENCIAS');
          if (refsIt.hasNext()) {
            const refsRoot = refsIt.next();
            const orderIt = refsRoot.getFoldersByName(orderId);
            while (orderIt.hasNext()) {
              const folder = orderIt.next();
              folder.setTrashed(true);
            }
          }
        } catch (err) {
          // Ignore folder cleanup error
        }
      }

      return jsonResponse_({ ok: true, deletedCount: deletedCount });
    }

    return jsonResponse_({ ok: false, error: 'Acción desconocida: ' + action });
  } catch (err) {
    return jsonResponse_({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}
