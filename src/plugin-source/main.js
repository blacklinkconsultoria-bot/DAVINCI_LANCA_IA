/**
 * Lança AI (Versão 1) - Processo Principal Electron para DaVinci Resolve Studio (Windows)
 * 100% JavaScript puro (CommonJS), sem etapas de build ou dependências externas.
 */

const { app, BrowserWindow, dialog, ipcMain, nativeImage, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const https = require('https');
const { execFile } = require('child_process');

const PLUGIN_ID = 'com.lancavideos.ai';

let WorkflowIntegration = null;
let resolve = null;
let resolveInitError = '';

try {
  WorkflowIntegration = require('./WorkflowIntegration.node');
  WorkflowIntegration.Initialize(PLUGIN_ID);
  resolve = WorkflowIntegration.GetResolve();
} catch (err) {
  resolveInitError =
    'Falha ao carregar ./WorkflowIntegration.node ou conectar ao DaVinci Resolve Studio: ' +
    (err && err.message ? err.message : String(err));
}

let mainWindow = null;
let lastExportedPngPath = '';

/**
 * Garante a conexão ativa com o objeto resolve.
 */
function getResolveOrThrow() {
  if (!resolve && WorkflowIntegration) {
    try {
      WorkflowIntegration.Initialize(PLUGIN_ID);
      resolve = WorkflowIntegration.GetResolve();
    } catch (err) {
      resolveInitError = err && err.message ? err.message : String(err);
    }
  }
  if (!resolve) {
    throw new Error(
      resolveInitError ||
        'DaVinci Resolve Studio não conectado. Verifique se WorkflowIntegration.node está na pasta do plugin e abra pelo menu Workspace > Workflow Integrations > Lança AI.'
    );
  }
  return resolve;
}

/**
 * Retorna projeto, mediaPool e timeline ativos com validações claras.
 */
function getActiveSession() {
  const res = getResolveOrThrow();
  const projectManager = res.GetProjectManager();
  if (!projectManager) {
    throw new Error('Não foi possível acessar o Project Manager do DaVinci Resolve.');
  }
  const project = projectManager.GetCurrentProject();
  if (!project) {
    throw new Error('Nenhum projeto aberto no DaVinci Resolve. Abra um projeto primeiro.');
  }
  const timeline = project.GetCurrentTimeline();
  if (!timeline) {
    throw new Error('Nenhuma timeline ativa no projeto. Abra uma timeline antes de continuar.');
  }
  const mediaPool = project.GetMediaPool();
  if (!mediaPool) {
    throw new Error('Não foi possível acessar o Media Pool do projeto.');
  }
  return { res, projectManager, project, timeline, mediaPool };
}

/**
 * Extrai o caminho físico no disco de um MediaPoolItem, se existir.
 */
function extractFilePathFromMediaPoolItem(mpi) {
  if (!mpi || typeof mpi.GetClipProperty !== 'function') return '';
  try {
    const fp = mpi.GetClipProperty('File Path');
    if (fp && typeof fp === 'string' && fp.trim().length > 0) {
      return fp.trim();
    }
  } catch (_err) {
    // Segue para próximo fallback
  }
  return '';
}

/**
 * Busca recursivamente o primeiro arquivo com caminho em disco dentro do Media Pool.
 */
function findFirstFilePathInFolder(folder) {
  if (!folder) return '';
  try {
    const clips = folder.GetClipList() || [];
    for (let i = 0; i < clips.length; i++) {
      const fp = extractFilePathFromMediaPoolItem(clips[i]);
      if (fp) return fp;
    }
    const subFolders = folder.GetSubFolderList() || [];
    for (let j = 0; j < subFolders.length; j++) {
      const nested = findFirstFilePathInFolder(subFolders[j]);
      if (nested) return nested;
    }
  } catch (_err) {
    // Ignora pastas inacessíveis
  }
  return '';
}

/**
 * Descobre o diretório base do vídeo sob a agulha (com fallback para V1 e Media Pool).
 */
function discoverBaseMediaDirectory(timeline, mediaPool) {
  // 1. Vídeo exatamente sob a agulha (playhead)
  try {
    const currentItem = timeline.GetCurrentVideoItem();
    if (currentItem && typeof currentItem.GetMediaPoolItem === 'function') {
      const fp = extractFilePathFromMediaPoolItem(currentItem.GetMediaPoolItem());
      if (fp) return path.dirname(fp);
    }
  } catch (_err) {
    // Continua para fallback
  }

  // 2. Primeiro clipe da faixa V1 (e faixas de vídeo seguintes se V1 estiver vazia)
  try {
    const videoTrackCount = timeline.GetTrackCount('video') || 1;
    for (let trackIdx = 1; trackIdx <= videoTrackCount; trackIdx++) {
      const items = timeline.GetItemListInTrack('video', trackIdx) || [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item && typeof item.GetMediaPoolItem === 'function') {
          const fp = extractFilePathFromMediaPoolItem(item.GetMediaPoolItem());
          if (fp) return path.dirname(fp);
        }
      }
    }
  } catch (_err) {
    // Continua para fallback
  }

  // 3. Fallback para o primeiro clipe encontrado no Media Pool
  try {
    const rootFolder = mediaPool.GetRootFolder();
    const fp = findFirstFilePathInFolder(rootFolder);
    if (fp) return path.dirname(fp);
  } catch (_err) {
    // Continua para fallback final
  }

  // 4. Fallback seguro em Documentos/LancaAI
  return path.join(app.getPath('documents'), 'LancaAI');
}

/**
 * Gera timestamp limpo para nomes de arquivos (YYYYMMDD_HHMMSS).
 */
function makeTimestamp() {
  const now = new Date();
  const p = function (n) {
    return String(n).padStart(2, '0');
  };
  return (
    now.getFullYear() +
    p(now.getMonth() + 1) +
    p(now.getDate()) +
    '_' +
    p(now.getHours()) +
    p(now.getMinutes()) +
    p(now.getSeconds())
  );
}

/**
 * Retorna a pasta Documentos/LancaAI garantindo sua criação.
 */
function getDataDirectory() {
  const dir = path.join(app.getPath('documents'), 'LancaAI');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Renderiza um HTML 1080x1920 em uma BrowserWindow invisível (offscreen) e salva o PNG nítido.
 */
async function renderHtmlToPng1080x1920(htmlContent, outputPngPath) {
  const tempHtmlPath = path.join(
    os.tmpdir(),
    'lanca_ai_render_' + Date.now() + '_' + Math.floor(Math.random() * 10000) + '.html'
  );

  fs.writeFileSync(tempHtmlPath, htmlContent, 'utf8');

  const offscreenWin = new BrowserWindow({
    width: 1080,
    height: 1920,
    useContentSize: true,
    show: false,
    frame: false,
    transparent: false,
    enableLargerThanScreen: true,
    backgroundColor: '#000000',
    webPreferences: {
      offscreen: true,
      nodeIntegration: false,
      contextIsolation: true
    }
  });

  try {
    // Garante tamanho exato de conteúdo 1080x1920 independentemente da escala do monitor no Windows
    offscreenWin.setContentSize(1080, 1920);
    await offscreenWin.loadFile(tempHtmlPath);

    // Aguarda fontes, imagens e dois frames de pintura antes da captura
    await offscreenWin.webContents.executeJavaScript(`
      (async () => {
        if (document.fonts && document.fonts.ready) {
          try { await document.fonts.ready; } catch (e) {}
        }
        const imgs = Array.from(document.images || []);
        await Promise.all(imgs.map((img) => {
          if (img.complete && img.naturalWidth > 0) return Promise.resolve();
          return new Promise((resolveImg) => {
            img.addEventListener('load', resolveImg, { once: true });
            img.addEventListener('error', resolveImg, { once: true });
            setTimeout(resolveImg, 4000);
          });
        }));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return true;
      })();
    `);

    // Pequena pausa extra para estabilização de backdrop-filter / blur no motor offscreen
    await new Promise(function (r) {
      setTimeout(r, 180);
    });

    const nativeImg = await offscreenWin.webContents.capturePage({
      x: 0,
      y: 0,
      width: 1080,
      height: 1920
    });

    const size = nativeImg.getSize();
    const finalImg =
      size.width !== 1080 || size.height !== 1920
        ? nativeImg.resize({ width: 1080, height: 1920, quality: 'best' })
        : nativeImg;

    const pngBuffer = finalImg.toPNG();
    if (!pngBuffer || pngBuffer.length === 0) {
      throw new Error('A captura offscreen retornou uma imagem vazia.');
    }

    const outDir = path.dirname(outputPngPath);
    if (!fs.existsSync(outDir)) {
      fs.mkdirSync(outDir, { recursive: true });
    }
    fs.writeFileSync(outputPngPath, pngBuffer);
    return outputPngPath;
  } finally {
    try {
      if (!offscreenWin.isDestroyed()) {
        offscreenWin.destroy();
      }
    } catch (_err) {
      // Ignora erro no descarte
    }
    try {
      if (fs.existsSync(tempHtmlPath)) {
        fs.unlinkSync(tempHtmlPath);
      }
    } catch (_err) {
      // Ignora erro ao remover temporário
    }
  }
}

/**
 * Encontra a primeira faixa de vídeo livre ACIMA da camada mais alta ocupada no 1º frame.
 * Cria uma nova faixa com timeline.AddTrack("video") se todas estiverem ocupadas.
 */
function findTargetVideoTrackAboveOccupied(timeline, startFrame) {
  let trackCount = parseInt(timeline.GetTrackCount('video'), 10) || 1;
  let highestOccupiedTrack = 0;

  for (let t = 1; t <= trackCount; t++) {
    const items = timeline.GetItemListInTrack('video', t) || [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item) continue;
      const itemStart = parseInt(item.GetStart(), 10);
      const itemEnd = parseInt(item.GetEnd(), 10);
      if (itemStart <= startFrame && itemEnd > startFrame) {
        if (t > highestOccupiedTrack) {
          highestOccupiedTrack = t;
        }
        break;
      }
    }
  }

  let targetTrack = highestOccupiedTrack + 1;
  if (targetTrack > trackCount) {
    timeline.AddTrack('video');
    trackCount = parseInt(timeline.GetTrackCount('video'), 10) || targetTrack;
  }

  return targetTrack;
}

/**
 * Cria a janela principal do Lança AI (1220x820, redimensionável, tema escuro #141519).
 */
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1220,
    height: 820,
    minWidth: 1020,
    minHeight: 680,
    resizable: true,
    title: 'Lança AI — Estúdio de Capas',
    backgroundColor: '#141519',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));

  mainWindow.once('ready-to-show', function () {
    mainWindow.show();
  });

  mainWindow.on('closed', function () {
    mainWindow = null;
  });
}

/* ============================================================================
 * HANDLERS IPC OFICIAIS DO LANÇA AI
 * ============================================================================ */

/**
 * 1) "capturar-frame"
 * Salva o frame atual via project.ExportCurrentFrameAsStill(caminhoPng) na subpasta CAPAS.
 */
ipcMain.handle('capturar-frame', async function () {
  try {
    const { project, timeline, mediaPool } = getActiveSession();
    const baseDir = discoverBaseMediaDirectory(timeline, mediaPool);
    const capasDir = path.join(baseDir, 'CAPAS');

    if (!fs.existsSync(capasDir)) {
      fs.mkdirSync(capasDir, { recursive: true });
    }

    const timecode = (timeline.GetCurrentTimecode && timeline.GetCurrentTimecode()) || '01:00:00:00';
    const fileName = 'FRAME_' + makeTimestamp() + '.png';
    const caminhoPng = path.join(capasDir, fileName);

    // ATENÇÃO: ExportCurrentFrameAsStill pertence a `project`, NÃO a `timeline`.
    const exported = project.ExportCurrentFrameAsStill(caminhoPng);
    if (!exported || !fs.existsSync(caminhoPng)) {
      throw new Error(
        'O DaVinci Resolve não conseguiu exportar o frame atual. Verifique se a agulha está sobre um clipe visível e se você tem permissão de escrita em: ' +
          capasDir
      );
    }

    const base64 = fs.readFileSync(caminhoPng).toString('base64');

    return {
      ok: true,
      framePath: caminhoPng,
      imageDataUrl: 'data:image/png;base64,' + base64,
      timecode: timecode,
      capasDir: capasDir,
      capasFolderName: path.basename(capasDir)
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

/**
 * 2) "exportar-e-inserir-capa"
 * Renderiza o HTML 1080x1920 offscreen, salva PNG na pasta CAPAS, importa no Media Pool
 * e insere no 1º frame da primeira faixa livre acima da camada mais alta ocupada.
 */
ipcMain.handle('exportar-e-inserir-capa', async function (_event, payload) {
  try {
    const html = payload && payload.html ? String(payload.html) : '';
    let capasDir = payload && payload.capasDir ? String(payload.capasDir).trim() : '';

    if (!html) {
      throw new Error('Conteúdo HTML da capa está vazio.');
    }

    const { timeline, mediaPool } = getActiveSession();

    if (!capasDir) {
      const baseDir = discoverBaseMediaDirectory(timeline, mediaPool);
      capasDir = path.join(baseDir, 'CAPAS');
    }
    if (!fs.existsSync(capasDir)) {
      fs.mkdirSync(capasDir, { recursive: true });
    }

    const pngFileName = 'CAPA_LancaAI_' + makeTimestamp() + '.png';
    const pngPath = path.join(capasDir, pngFileName);

    await renderHtmlToPng1080x1920(html, pngPath);

    // Importa PNG no Media Pool
    const importedItems = mediaPool.ImportMedia([pngPath]);
    if (!importedItems || !importedItems.length) {
      throw new Error('A capa PNG foi salva em disco, mas o Media Pool não conseguiu importá-la.');
    }
    const mediaPoolItem = importedItems[0];

    // Descobre primeiro frame e faixa livre acima da camada mais alta ocupada
    const startFrame = parseInt(timeline.GetStartFrame(), 10) || 0;
    const targetTrack = findTargetVideoTrackAboveOccupied(timeline, startFrame);

    // Calcula duração curta (1 frame ou ~3 frames para capa de abertura nítida no 1º frame)
    const clipInfo = {
      mediaPoolItem: mediaPoolItem,
      trackIndex: targetTrack,
      recordFrame: startFrame,
      mediaType: 1
    };

    const appended = mediaPool.AppendToTimeline([clipInfo]);
    if (!appended || !appended.length) {
      throw new Error(
        'Não foi possível inserir a capa na faixa V' +
          targetTrack +
          '. Verifique se a faixa não está travada (Locked) no DaVinci Resolve.'
      );
    }

    // Move a agulha para o início da timeline para visualização imediata
    if (typeof timeline.GetStartTimecode === 'function' && typeof timeline.SetCurrentTimecode === 'function') {
      const startTc = timeline.GetStartTimecode();
      if (startTc) {
        timeline.SetCurrentTimecode(startTc);
      }
    }

    lastExportedPngPath = pngPath;

    return {
      ok: true,
      pngPath: pngPath,
      trackIndex: targetTrack,
      startFrame: startFrame,
      message: 'Capa 1080x1920 inserida no 1º frame da faixa V' + targetTrack + ' com sucesso!'
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

/**
 * 3) "atualizar-capa-disco"
 * Sobrescreve o último PNG exportado com uma nova captura 1080x1920 offscreen.
 */
ipcMain.handle('atualizar-capa-disco', async function (_event, payload) {
  try {
    const html = payload && payload.html ? String(payload.html) : '';
    const requestedPath = payload && payload.pngPath ? String(payload.pngPath).trim() : '';
    const targetPath = requestedPath || lastExportedPngPath;

    if (!html) {
      throw new Error('Conteúdo HTML da capa está vazio.');
    }
    if (!targetPath) {
      throw new Error(
        'Nenhuma capa foi inserida ainda nesta sessão. Clique primeiro em "Inserir Capa no 1º Frame".'
      );
    }

    await renderHtmlToPng1080x1920(html, targetPath);
    lastExportedPngPath = targetPath;

    return {
      ok: true,
      pngPath: targetPath,
      message: 'Capa atualizada em disco! O DaVinci Resolve recarrega a imagem automaticamente.'
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

/**
 * 4) "carregar-dados" e "salvar-dados"
 * Persiste config.json (API OpenRouter, slugs e preferências de Cache) e layouts.json em Documentos/LancaAI/.
 */
function getDefaultConfig() {
  return {
    apiKey: '',
    modelSlug: 'qwen/qwen-2.5-coder-32b-instruct',
    vfxVideoModelSlug: 'alibaba/wan-2.6',
    vfxImageModelSlug: 'google/gemini-2.5-flash-image-preview',
    cacheClipPath: '',
    cacheAlertLimitGb: 30
  };
}

function readConfigJson() {
  const dataDir = getDataDirectory();
  const configPath = path.join(dataDir, 'config.json');
  let config = getDefaultConfig();

  if (fs.existsSync(configPath)) {
    try {
      const parsedConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (parsedConfig && typeof parsedConfig === 'object') {
        config = Object.assign(config, parsedConfig);
      }
    } catch (_err) {
      // Mantém configuração padrão se JSON estiver corrompido
    }
  }

  const parsedLimit = Number(config.cacheAlertLimitGb);
  config.cacheAlertLimitGb =
    Number.isFinite(parsedLimit) && parsedLimit >= 1 && parsedLimit <= 5000
      ? Math.round(parsedLimit * 10) / 10
      : 30;
  config.cacheClipPath = typeof config.cacheClipPath === 'string' ? config.cacheClipPath.trim() : '';

  return { dataDir: dataDir, configPath: configPath, config: config };
}

function writeConfigPatch(patch) {
  const current = readConfigJson();
  const merged = Object.assign({}, current.config, patch || {});
  const parsedLimit = Number(merged.cacheAlertLimitGb);
  merged.cacheAlertLimitGb =
    Number.isFinite(parsedLimit) && parsedLimit >= 1 && parsedLimit <= 5000
      ? Math.round(parsedLimit * 10) / 10
      : 30;
  merged.cacheClipPath = typeof merged.cacheClipPath === 'string' ? merged.cacheClipPath.trim() : '';
  fs.writeFileSync(current.configPath, JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

ipcMain.handle('carregar-dados', async function () {
  try {
    const loaded = readConfigJson();
    const dataDir = loaded.dataDir;
    const layoutsPath = path.join(dataDir, 'layouts.json');
    let customLayouts = [];

    if (fs.existsSync(layoutsPath)) {
      try {
        const parsedLayouts = JSON.parse(fs.readFileSync(layoutsPath, 'utf8'));
        if (Array.isArray(parsedLayouts)) {
          customLayouts = parsedLayouts;
        }
      } catch (_err) {
        customLayouts = [];
      }
    }

    return {
      ok: true,
      dataDir: dataDir,
      config: loaded.config,
      customLayouts: customLayouts,
      resolveConnected: Boolean(resolve),
      resolveError: resolveInitError
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

ipcMain.handle('salvar-dados', async function (_event, payload) {
  try {
    const dataDir = getDataDirectory();
    const layoutsPath = path.join(dataDir, 'layouts.json');

    if (payload && payload.config && typeof payload.config === 'object') {
      writeConfigPatch(payload.config);
    }

    if (payload && Array.isArray(payload.customLayouts)) {
      fs.writeFileSync(layoutsPath, JSON.stringify(payload.customLayouts, null, 2), 'utf8');
    }

    return { ok: true, dataDir: dataDir };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

/* ============================================================================
 * UTILITARIOS E HANDLERS IPC DA FASE 2 — VFX & VIDEO IA (OPENROUTER)
 * ============================================================================ */

function parseTimecodeToFrames(tc, fps, forceDropFrame) {
  if (!tc || typeof tc !== 'string') return 0;
  const trimmed = tc.trim();
  const isDrop = typeof forceDropFrame === 'boolean' ? forceDropFrame : trimmed.indexOf(';') !== -1;
  const parts = trimmed.replace(/;/g, ':').split(':').map(function (v) {
    return parseInt(v, 10) || 0;
  });
  if (parts.length !== 4) return 0;
  const rate = Math.max(1, Math.round(parseFloat(fps) || 24));
  const baseFrames = (parts[0] * 3600 + parts[1] * 60 + parts[2]) * rate + parts[3];
  if (isDrop && (rate === 30 || rate === 60)) {
    const dropFrames = rate === 60 ? 4 : 2;
    const totalMinutes = parts[0] * 60 + parts[1];
    return Math.max(0, baseFrames - dropFrames * (totalMinutes - Math.floor(totalMinutes / 10)));
  }
  return Math.max(0, baseFrames);
}

function getCurrentPlayheadRecordFrame(project, timeline) {
  const startFrame = parseInt(timeline.GetStartFrame(), 10) || 0;
  try {
    const fps =
      (timeline.GetSetting && timeline.GetSetting('timelineFrameRate')) ||
      (project.GetSetting && project.GetSetting('timelineFrameRate')) ||
      '24';
    const currentTc = timeline.GetCurrentTimecode && timeline.GetCurrentTimecode();
    const startTc = timeline.GetStartTimecode && timeline.GetStartTimecode();
    if (currentTc && startTc) {
      const delta = parseTimecodeToFrames(currentTc, fps) - parseTimecodeToFrames(startTc, fps);
      if (delta >= 0) return startFrame + delta;
    } else if (currentTc) {
      return parseTimecodeToFrames(currentTc, fps);
    }
  } catch (_err) {
    // Fallback para startFrame
  }
  return startFrame;
}

function httpRequestJson(urlStr, options) {
  return new Promise(function (resolvePromise, rejectPromise) {
    const parsed = new URL(urlStr);
    const transport = parsed.protocol === 'http:' ? http : https;
    const method = (options && options.method) || 'GET';
    const headers = Object.assign({}, (options && options.headers) || {});
    let bodyStr = '';

    if (options && options.body !== undefined) {
      bodyStr = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
      headers['Content-Length'] = Buffer.byteLength(bodyStr);
    }

    const req = transport.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
        path: parsed.pathname + parsed.search,
        method: method,
        headers: headers
      },
      function (res) {
        const chunks = [];
        res.on('data', function (chunk) {
          chunks.push(chunk);
        });
        res.on('end', function () {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : {};
          } catch (_e) {
            json = { raw: raw };
          }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolvePromise({ statusCode: res.statusCode, data: json, raw: raw });
          } else {
            const errMsg =
              (json && json.error && (json.error.message || json.error)) ||
              (json && json.message) ||
              raw.slice(0, 260) ||
              'Erro HTTP ' + res.statusCode;
            rejectPromise(new Error('OpenRouter (' + res.statusCode + '): ' + errMsg));
          }
        });
      }
    );

    req.on('error', function (err) {
      rejectPromise(err);
    });

    if (bodyStr) {
      req.write(bodyStr);
    }
    req.end();
  });
}

function downloadBinaryToFile(urlStr, destPath, headers, redirectsLeft) {
  const maxRedirects = typeof redirectsLeft === 'number' ? redirectsLeft : 5;
  return new Promise(function (resolvePromise, rejectPromise) {
    const parsed = new URL(urlStr);
    const transport = parsed.protocol === 'http:' ? http : https;

    const req = transport.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
        path: parsed.pathname + parsed.search,
        method: 'GET',
        headers: headers || {}
      },
      function (res) {
        if (
          [301, 302, 303, 307, 308].indexOf(res.statusCode) !== -1 &&
          res.headers.location &&
          maxRedirects > 0
        ) {
          res.resume();
          const nextUrl = new URL(res.headers.location, urlStr).toString();
          downloadBinaryToFile(nextUrl, destPath, {}, maxRedirects - 1)
            .then(resolvePromise)
            .catch(rejectPromise);
          return;
        }

        if (res.statusCode < 200 || res.statusCode >= 300) {
          const errChunks = [];
          res.on('data', function (c) { errChunks.push(c); });
          res.on('end', function () {
            rejectPromise(
              new Error(
                'Falha ao baixar mídia gerada (HTTP ' +
                  res.statusCode +
                  '): ' +
                  Buffer.concat(errChunks).toString('utf8').slice(0, 180)
              )
            );
          });
          return;
        }

        const dir = path.dirname(destPath);
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }

        const fileStream = fs.createWriteStream(destPath);
        res.pipe(fileStream);
        fileStream.on('finish', function () {
          fileStream.close(function () {
            resolvePromise(destPath);
          });
        });
        fileStream.on('error', function (err) {
          rejectPromise(err);
        });
      }
    );

    req.on('error', function (err) {
      rejectPromise(err);
    });
    req.end();
  });
}

function extractImageSourceFromOpenRouterChat(data) {
  const choice = data && data.choices && data.choices[0];
  const msg = choice && choice.message;
  if (!msg) return '';

  // 1. Formato padrão OpenRouter image generation (message.images)
  if (Array.isArray(msg.images) && msg.images.length > 0) {
    const first = msg.images[0];
    if (typeof first === 'string') return first;
    if (first && first.image_url && first.image_url.url) return first.image_url.url;
    if (first && first.url) return first.url;
  }

  // 2. Content como array multimodal
  if (Array.isArray(msg.content)) {
    for (let i = 0; i < msg.content.length; i++) {
      const part = msg.content[i];
      if (part && part.type === 'image_url' && part.image_url && part.image_url.url) {
        return part.image_url.url;
      }
      if (part && part.b64_json) {
        return 'data:image/png;base64,' + part.b64_json;
      }
    }
  }

  // 3. Content como texto contendo data URI ou URL de imagem
  if (typeof msg.content === 'string') {
    const dataUriMatch = msg.content.match(/data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]+/);
    if (dataUriMatch) return dataUriMatch[0];
    const urlMatch = msg.content.match(/https?:\/\/[^\s)"']+\.(?:png|jpg|jpeg|webp)(?:\?[^\s)"']*)?/i);
    if (urlMatch) return urlMatch[0];
  }

  return '';
}

function sleep(ms) {
  return new Promise(function (r) {
    setTimeout(r, ms);
  });
}

/* ============================================================================
 * HANDLERS IPC DA FASE 2 (PARTE 1) — VFX AVANCADO, MASCARA E TIMELINE
 * ============================================================================ */

/**
 * Calcula a orientação padrão (9:16, 16:9, 1:1 ou 4:5) mais próxima da resolução da timeline.
 */
function detectOrientationFromResolution(width, height) {
  const w = parseFloat(width) || 1920;
  const h = parseFloat(height) || 1080;
  if (w <= 0 || h <= 0) return '16:9';

  const ratio = w / h;
  const candidates = [
    { label: '9:16', value: 9 / 16 },
    { label: '4:5', value: 4 / 5 },
    { label: '1:1', value: 1 },
    { label: '16:9', value: 16 / 9 }
  ];

  let best = candidates[0];
  let bestDiff = Math.abs(ratio - best.value);
  for (let i = 1; i < candidates.length; i++) {
    const diff = Math.abs(ratio - candidates[i].value);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = candidates[i];
    }
  }
  return best.label;
}

/**
 * Encontra a primeira faixa de vídeo livre ACIMA da camada mais alta ocupada
 * na região [rangeStart, rangeStart + durationFrames). Cria nova faixa se necessário.
 */
function findTargetVideoTrackAboveOccupiedRange(timeline, rangeStart, durationFrames) {
  let trackCount = parseInt(timeline.GetTrackCount('video'), 10) || 1;
  const span = Math.max(1, parseInt(durationFrames, 10) || 1);
  const rangeEnd = rangeStart + span;
  let highestOccupiedTrack = 0;

  for (let t = 1; t <= trackCount; t++) {
    const items = timeline.GetItemListInTrack('video', t) || [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item) continue;
      const itemStart = parseInt(item.GetStart(), 10);
      const itemEnd = parseInt(item.GetEnd(), 10);
      if (itemStart < rangeEnd && itemEnd > rangeStart) {
        if (t > highestOccupiedTrack) {
          highestOccupiedTrack = t;
        }
        break;
      }
    }
  }

  const targetTrack = highestOccupiedTrack + 1;
  if (targetTrack > trackCount) {
    timeline.AddTrack('video');
  }
  return targetTrack;
}

/**
 * 1) "obter-info-timeline"
 * Lê resolução, FPS, timecode atual, startFrame, recordFrame e calcula orientação padrão.
 */
ipcMain.handle('obter-info-timeline', async function () {
  try {
    const { project, timeline, mediaPool } = getActiveSession();

    const rawWidth =
      (timeline.GetSetting && timeline.GetSetting('timelineResolutionWidth')) ||
      (project.GetSetting && project.GetSetting('timelineResolutionWidth')) ||
      '1080';
    const rawHeight =
      (timeline.GetSetting && timeline.GetSetting('timelineResolutionHeight')) ||
      (project.GetSetting && project.GetSetting('timelineResolutionHeight')) ||
      '1920';
    const rawFps =
      (timeline.GetSetting && timeline.GetSetting('timelineFrameRate')) ||
      (project.GetSetting && project.GetSetting('timelineFrameRate')) ||
      '24';

    const timelineResolutionWidth = parseInt(rawWidth, 10) || 1080;
    const timelineResolutionHeight = parseInt(rawHeight, 10) || 1920;
    const timelineFrameRate = String(rawFps).trim() || '24';
    const timecode = (timeline.GetCurrentTimecode && timeline.GetCurrentTimecode()) || '01:00:00:00';
    const startFrame = parseInt(timeline.GetStartFrame(), 10) || 0;
    const recordFrame = getCurrentPlayheadRecordFrame(project, timeline);
    const orientacao = detectOrientationFromResolution(
      timelineResolutionWidth,
      timelineResolutionHeight
    );
    const pastaProjeto = discoverBaseMediaDirectory(timeline, mediaPool);
    const timelineName = (timeline.GetName && timeline.GetName()) || '';

    return {
      ok: true,
      timelineResolutionWidth: timelineResolutionWidth,
      timelineResolutionHeight: timelineResolutionHeight,
      timelineFrameRate: timelineFrameRate,
      fps: parseFloat(timelineFrameRate) || 24,
      timecode: timecode,
      startFrame: startFrame,
      recordFrame: recordFrame,
      orientacao: orientacao,
      aspectRatio: orientacao,
      pastaProjeto: pastaProjeto,
      timelineName: timelineName
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

/**
 * 2) "capturar-frame-vfx"
 * Cria VFX_IA/refs/ na pasta do projeto, exporta o frame atual via project.ExportCurrentFrameAsStill,
 * converte via nativeImage para JPEG 92% em Data URL Base64 e retorna path, dataUrl, timecode e recordFrame.
 */
ipcMain.handle('capturar-frame-vfx', async function () {
  try {
    const { project, timeline, mediaPool } = getActiveSession();
    const baseDir = discoverBaseMediaDirectory(timeline, mediaPool);
    const refsDir = path.join(baseDir, 'VFX_IA', 'refs');

    if (!fs.existsSync(refsDir)) {
      fs.mkdirSync(refsDir, { recursive: true });
    }

    const timecode = (timeline.GetCurrentTimecode && timeline.GetCurrentTimecode()) || '01:00:00:00';
    const recordFrame = getCurrentPlayheadRecordFrame(project, timeline);
    const uniqueSuffix = String(Math.floor(Math.random() * 1000)).padStart(3, '0');
    const fileName = 'REF_' + makeTimestamp() + '_' + uniqueSuffix + '.png';
    const caminhoPng = path.join(refsDir, fileName);

    // ATENÇÃO: ExportCurrentFrameAsStill pertence a `project`, NÃO a `timeline`.
    const exported = project.ExportCurrentFrameAsStill(caminhoPng);
    if (!exported || !fs.existsSync(caminhoPng)) {
      throw new Error(
        'O DaVinci Resolve não conseguiu exportar o frame atual. Verifique se a agulha está sobre um clipe visível e se há permissão de escrita em: ' +
          refsDir
      );
    }

    let dataUrl = '';
    try {
      let img = nativeImage.createFromPath(caminhoPng);
      if (!img || img.isEmpty()) {
        img = nativeImage.createFromBuffer(fs.readFileSync(caminhoPng));
      }
      if (img && !img.isEmpty()) {
        const jpegBuffer = img.toJPEG(92);
        if (jpegBuffer && jpegBuffer.length > 0) {
          dataUrl = 'data:image/jpeg;base64,' + jpegBuffer.toString('base64');
        }
      }
    } catch (_imgErr) {
      // Fallback para leitura direta do PNG abaixo
    }

    if (!dataUrl) {
      const pngBase64 = fs.readFileSync(caminhoPng).toString('base64');
      dataUrl = 'data:image/png;base64,' + pngBase64;
    }

    return {
      ok: true,
      path: caminhoPng,
      dataUrl: dataUrl,
      timecode: timecode,
      recordFrame: recordFrame,
      pastaProjeto: baseDir,
      vfxDir: path.join(baseDir, 'VFX_IA')
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

/**
 * 3) "salvar-resultado-vfx"
 * Recebe { urlOuBase64, tipo ("video" ou "imagem"), pastaProjeto } e salva .mp4 ou .png em VFX_IA/.
 */
ipcMain.handle('salvar-resultado-vfx', async function (_event, payload) {
  try {
    const source = String((payload && payload.urlOuBase64) || '').trim();
    const tipoRaw = String((payload && payload.tipo) || 'video').trim().toLowerCase();
    const isVideo = tipoRaw === 'video' || tipoRaw === 'mp4';
    const reqHeaders = (payload && payload.headers && typeof payload.headers === 'object')
      ? payload.headers
      : {};
    let pastaProjeto = String((payload && payload.pastaProjeto) || '').trim();

    if (!source) {
      throw new Error('Nenhum conteúdo (URL ou Base64) foi enviado para salvar.');
    }

    if (!pastaProjeto) {
      try {
        const session = getActiveSession();
        pastaProjeto = discoverBaseMediaDirectory(session.timeline, session.mediaPool);
      } catch (_err) {
        pastaProjeto = getDataDirectory();
      }
    }

    const vfxDir = path.basename(pastaProjeto).toUpperCase() === 'VFX_IA'
      ? pastaProjeto
      : path.join(pastaProjeto, 'VFX_IA');

    if (!fs.existsSync(vfxDir)) {
      fs.mkdirSync(vfxDir, { recursive: true });
    }

    const ext = isVideo ? '.mp4' : '.png';
    const prefix = isVideo ? 'VFX_VIDEO_' : 'VFX_IMG_';
    const uniqueSuffix = String(Math.floor(Math.random() * 1000)).padStart(3, '0');
    const fileName = prefix + makeTimestamp() + '_' + uniqueSuffix + ext;
    const destPath = path.join(vfxDir, fileName);

    if (/^https?:\/\//i.test(source)) {
      await downloadBinaryToFile(source, destPath, reqHeaders);
    } else {
      const base64Clean = source.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
      const buffer = Buffer.from(base64Clean, 'base64');
      if (!buffer || buffer.length === 0) {
        throw new Error('Os dados Base64 recebidos estão vazios ou inválidos.');
      }
      fs.writeFileSync(destPath, buffer);
    }

    if (!fs.existsSync(destPath)) {
      throw new Error('Falha ao gravar o arquivo final em disco: ' + destPath);
    }

    return {
      ok: true,
      filePath: destPath,
      path: destPath,
      fileName: fileName,
      vfxDir: vfxDir,
      tipo: isVideo ? 'video' : 'imagem'
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

/**
 * 4) "inserir-vfx-timeline"
 * Recebe { filePath, recordFrame }, importa no Media Pool, acha a primeira faixa livre ACIMA
 * da camada mais alta ocupada na região do recordFrame (criando nova faixa se necessário)
 * e insere exatamente no recordFrame original via AppendToTimeline.
 */
ipcMain.handle('inserir-vfx-timeline', async function (_event, payload) {
  try {
    const filePath = String((payload && (payload.filePath || payload.path)) || '').trim();
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error('Arquivo gerado não encontrado em disco: ' + filePath);
    }

    const { project, timeline, mediaPool } = getActiveSession();

    const importedItems = mediaPool.ImportMedia([filePath]);
    if (!importedItems || !importedItems.length) {
      throw new Error('O DaVinci Resolve não conseguiu importar o arquivo no Media Pool.');
    }

    const mediaPoolItem = importedItems[0];

    const hasExplicitFrame =
      payload &&
      payload.recordFrame !== undefined &&
      payload.recordFrame !== null &&
      payload.recordFrame !== '' &&
      !isNaN(Number(payload.recordFrame));

    const targetFrame = hasExplicitFrame
      ? parseInt(payload.recordFrame, 10)
      : getCurrentPlayheadRecordFrame(project, timeline);

    let durationFrames = 1;
    try {
      if (mediaPoolItem && typeof mediaPoolItem.GetClipProperty === 'function') {
        const framesProp = parseInt(mediaPoolItem.GetClipProperty('Frames'), 10);
        if (framesProp && framesProp > 0) {
          durationFrames = framesProp;
        }
      }
    } catch (_propErr) {
      durationFrames = 1;
    }

    const targetTrack = findTargetVideoTrackAboveOccupiedRange(timeline, targetFrame, durationFrames);

    const clipInfo = {
      mediaPoolItem: mediaPoolItem,
      trackIndex: targetTrack,
      recordFrame: targetFrame,
      mediaType: 1
    };

    const appended = mediaPool.AppendToTimeline([clipInfo]);
    if (!appended || !appended.length) {
      throw new Error(
        'Não foi possível inserir o clipe na faixa V' +
          targetTrack +
          '. Verifique se a faixa não está travada (Locked) no DaVinci Resolve.'
      );
    }

    return {
      ok: true,
      trackIndex: targetTrack,
      recordFrame: targetFrame,
      filePath: filePath,
      message: 'Mídia inserida no frame ' + targetFrame + ' da faixa V' + targetTrack + ' com sucesso!'
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

/* ============================================================================
 * FONTES DISPONIVEIS NO DAVINCI RESOLVE / SISTEMA OPERACIONAL
 * ============================================================================ */

let cachedSystemFonts = null;

const FALLBACK_RESOLVE_FONTS = [
  'Arial',
  'Arial Black',
  'Bahnschrift',
  'Calibri',
  'Cambria',
  'Candara',
  'Century Gothic',
  'Comic Sans MS',
  'Consolas',
  'Constantia',
  'Corbel',
  'Courier New',
  'Ebrima',
  'Franklin Gothic Medium',
  'Gabriola',
  'Georgia',
  'Impact',
  'Ink Free',
  'Lucida Console',
  'Lucida Sans Unicode',
  'Microsoft Sans Serif',
  'Open Sans',
  'Palatino Linotype',
  'Segoe Print',
  'Segoe Script',
  'Segoe UI',
  'Segoe UI Black',
  'Segoe UI Semibold',
  'Tahoma',
  'Times New Roman',
  'Trebuchet MS',
  'Verdana'
];

function execFilePromise(cmd, args, options) {
  return new Promise(function (resolvePromise, rejectPromise) {
    execFile(
      cmd,
      args,
      Object.assign({ windowsHide: true, timeout: 7000, maxBuffer: 6 * 1024 * 1024 }, options || {}),
      function (err, stdout) {
        if (err) {
          rejectPromise(err);
          return;
        }
        resolvePromise(String(stdout || ''));
      }
    );
  });
}

function normalizeAndSortFonts(rawNames) {
  const seen = new Set();
  const clean = [];
  for (let i = 0; i < rawNames.length; i++) {
    const name = String(rawNames[i] || '')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (!name || name.length > 90 || name.startsWith('@') || name.startsWith('.')) {
      continue;
    }
    const key = name.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      clean.push(name);
    }
  }
  clean.sort(function (a, b) {
    return a.localeCompare(b, 'pt-BR', { sensitivity: 'base' });
  });
  return clean;
}

function cleanRegistryFontDisplayName(raw) {
  let name = String(raw || '').trim();
  name = name.replace(/\s*\((?:TrueType|OpenType|All res|VGA res|Type 1)\)\s*$/i, '').trim();
  if (name.indexOf(' & ') !== -1) {
    return name
      .split(/\s*&\s*/)
      .map(cleanRegistryFontDisplayName)
      .filter(Boolean);
  }
  name = name
    .replace(
      /\s+(?:Regular|Bold|Italic|Oblique|Light|Semilight|Semibold|DemiBold|Medium|Thin|Black|Heavy|ExtraBold|ExtraLight|UltraLight|Condensed|Expanded|Narrow|Book|Roman|Bold Italic|SemiBold Italic|Light Italic|Medium Italic)$/i,
      ''
    )
    .trim();
  return name ? [name] : [];
}

async function listWindowsFontsViaPowerShell() {
  const psScript =
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' +
    'Add-Type -AssemblyName System.Drawing; ' +
    '(New-Object System.Drawing.Text.InstalledFontCollection).Families | ForEach-Object { $_.Name }';

  const stdout = await execFilePromise('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    psScript
  ]);

  const lines = stdout
    .split(/\r?\n/)
    .map(function (l) {
      return l.trim();
    })
    .filter(Boolean);

  return normalizeAndSortFonts(lines);
}

async function listWindowsFontsViaRegistry() {
  const keys = [
    'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts',
    'HKCU\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts'
  ];
  const collected = [];

  for (let k = 0; k < keys.length; k++) {
    try {
      const stdout = await execFilePromise('reg.exe', ['query', keys[k]]);
      const lines = stdout.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const match = lines[i].match(/^\s+(.+?)\s+REG_SZ\s+/i);
        if (match && match[1]) {
          const parsed = cleanRegistryFontDisplayName(match[1]);
          for (let j = 0; j < parsed.length; j++) {
            collected.push(parsed[j]);
          }
        }
      }
    } catch (_err) {
      // Chave pode não existir em versões mais antigas do Windows
    }
  }

  return normalizeAndSortFonts(collected);
}

async function listUnixFonts() {
  try {
    const stdout = await execFilePromise('fc-list', [':', 'family']);
    const collected = [];
    const lines = stdout.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const parts = lines[i].split(',');
      for (let j = 0; j < parts.length; j++) {
        if (parts[j].trim()) collected.push(parts[j].trim());
      }
    }
    return normalizeAndSortFonts(collected);
  } catch (_err) {
    return [];
  }
}

async function getInstalledDaVinciFonts(forceRefresh) {
  if (!forceRefresh && Array.isArray(cachedSystemFonts) && cachedSystemFonts.length > 0) {
    return { fonts: cachedSystemFonts, source: 'cache' };
  }

  let fonts = [];
  let source = 'fallback';

  if (process.platform === 'win32') {
    try {
      fonts = await listWindowsFontsViaPowerShell();
      if (fonts.length > 0) {
        source = 'windows-installed';
      }
    } catch (_psErr) {
      fonts = [];
    }

    if (fonts.length === 0) {
      try {
        fonts = await listWindowsFontsViaRegistry();
        if (fonts.length > 0) {
          source = 'windows-registry';
        }
      } catch (_regErr) {
        fonts = [];
      }
    }
  } else {
    fonts = await listUnixFonts();
    if (fonts.length > 0) {
      source = 'system-fontconfig';
    }
  }

  if (fonts.length === 0) {
    fonts = normalizeAndSortFonts(FALLBACK_RESOLVE_FONTS);
    source = 'fallback';
  }

  cachedSystemFonts = fonts;
  return { fonts: fonts, source: source };
}

/**
 * Lista todas as fontes instaladas no Windows/sistema disponíveis para o DaVinci Resolve.
 */
ipcMain.handle('listar-fontes-sistema', async function (_event, payload) {
  try {
    const forceRefresh = Boolean(payload && payload.forceRefresh);
    const result = await getInstalledDaVinciFonts(forceRefresh);
    return {
      ok: true,
      fonts: result.fonts,
      count: result.fonts.length,
      source: result.source
    };
  } catch (err) {
    const fallback = normalizeAndSortFonts(FALLBACK_RESOLVE_FONTS);
    return {
      ok: true,
      fonts: fallback,
      count: fallback.length,
      source: 'fallback',
      warning: err && err.message ? err.message : String(err)
    };
  }
});

/* ============================================================================
 * HANDLERS IPC DA ABA COLOR (PARTE 1) — LUT .CUBE + ARVORE DE NOS CST/DWG (.DRX)
 * ============================================================================ */

/**
 * Retorna a pasta Documentos/LancaAI/PowerGrades garantindo sua criação.
 */
function getPowerGradesDirectory() {
  const dir = path.join(getDataDirectory(), 'PowerGrades');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Higieniza nome de arquivo para LUT .cube seguro no Windows e no Resolve.
 */
function sanitizeLutName(rawName) {
  let clean = String(rawName || '')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\.cube$/i, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 72);
  if (!clean) {
    clean = 'LancaAI_Look_' + makeTimestamp();
  }
  return clean;
}

/**
 * 1) "listar-perfis-drx"
 * Lista todos os arquivos .drx em Documentos/LancaAI/PowerGrades/
 * e retorna array [{ nome, path }] para o seletor de perfil de entrada (CST In / DWG).
 */
ipcMain.handle('listar-perfis-drx', async function () {
  try {
    const powerGradesDir = getPowerGradesDirectory();
    const entries = fs.readdirSync(powerGradesDir, { withFileTypes: true });
    const perfis = [];

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry.isFile()) continue;
      if (!/\.drx$/i.test(entry.name)) continue;

      const fullPath = path.join(powerGradesDir, entry.name);
      const displayName = entry.name.replace(/\.drx$/i, '');
      perfis.push({
        nome: displayName,
        path: fullPath
      });
    }

    perfis.sort(function (a, b) {
      return a.nome.localeCompare(b.nome, 'pt-BR', { sensitivity: 'base' });
    });

    return {
      ok: true,
      perfis: perfis,
      dir: powerGradesDir
    };
  } catch (err) {
    return {
      ok: false,
      perfis: [],
      error: err && err.message ? err.message : String(err)
    };
  }
});

/**
 * 2) "abrir-pasta-powergrades"
 * Abre Documentos/LancaAI/PowerGrades/ no Windows Explorer para facilitar jogar arquivos .drx lá.
 */
ipcMain.handle('abrir-pasta-powergrades', async function () {
  try {
    const powerGradesDir = getPowerGradesDirectory();
    const openErr = await shell.openPath(powerGradesDir);
    if (openErr) {
      throw new Error('Não foi possível abrir a pasta PowerGrades no Explorer: ' + openErr);
    }
    return {
      ok: true,
      dir: powerGradesDir,
      mensagem: 'Pasta PowerGrades aberta no Explorer.'
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

/**
 * Retorna (e cria, se permitido) a pasta raiz de LUTs do Lanca AI dentro do DaVinci Resolve.
 */
function getResolveLutRootDirectory() {
  const programDataBase = process.env.PROGRAMDATA || 'C:\\ProgramData';
  return path.join(
    programDataBase,
    'Blackmagic Design',
    'DaVinci Resolve',
    'Support',
    'LUT',
    'LancaAI'
  );
}

/**
 * Higieniza segmento de pasta/clipe (projeto ou clipe) para nome determinístico limpo.
 */
function sanitizePathSegment(rawName, fallbackName, maxLen) {
  const limit = maxLen || 42;
  let clean = String(rawName || '')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, limit);
  return clean || fallbackName || 'Padrao';
}

/**
 * 2b) "abrir-pasta-luts"
 * Abre a pasta oficial LUT/LancaAI do DaVinci Resolve no Windows Explorer
 * (onde ficam _Ativos/ por projeto e Biblioteca/ com looks salvos).
 */
ipcMain.handle('abrir-pasta-luts', async function () {
  try {
    const lutDir = getResolveLutRootDirectory();
    if (!fs.existsSync(lutDir)) {
      fs.mkdirSync(lutDir, { recursive: true });
    }
    const openErr = await shell.openPath(lutDir);
    if (openErr) {
      throw new Error('Não foi possível abrir a pasta de LUTs no Explorer: ' + openErr);
    }
    return {
      ok: true,
      dir: lutDir,
      mensagem: 'Pasta de LUTs (LancaAI) aberta no Explorer.'
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

/**
 * 3) "capturar-frame-color"
 * Cria COLOR/refs/ dentro da pasta de mídia do projeto, exporta o frame atual via
 * project.ExportCurrentFrameAsStill, converte para JPEG 94% Data URL Base64 via nativeImage
 * e retorna { ok, path, dataUrl, timecode, clipName, pastaColor }.
 */
ipcMain.handle('capturar-frame-color', async function () {
  try {
    const { project, timeline, mediaPool } = getActiveSession();
    const baseDir = discoverBaseMediaDirectory(timeline, mediaPool);
    const pastaColor = path.join(baseDir, 'COLOR');
    const refsDir = path.join(pastaColor, 'refs');

    if (!fs.existsSync(refsDir)) {
      fs.mkdirSync(refsDir, { recursive: true });
    }

    const timecode = (timeline.GetCurrentTimecode && timeline.GetCurrentTimecode()) || '01:00:00:00';
    let clipName = '';
    try {
      const currentItem = timeline.GetCurrentVideoItem && timeline.GetCurrentVideoItem();
      if (currentItem && typeof currentItem.GetName === 'function') {
        clipName = String(currentItem.GetName() || '').trim();
      }
    } catch (_clipErr) {
      clipName = '';
    }

    const uniqueSuffix = String(Math.floor(Math.random() * 1000)).padStart(3, '0');
    const fileName = 'COLOR_REF_' + makeTimestamp() + '_' + uniqueSuffix + '.png';
    const caminhoPng = path.join(refsDir, fileName);

    // ATENÇÃO: ExportCurrentFrameAsStill pertence a `project`, NÃO a `timeline`.
    const exported = project.ExportCurrentFrameAsStill(caminhoPng);
    if (!exported || !fs.existsSync(caminhoPng)) {
      throw new Error(
        'O DaVinci Resolve não conseguiu capturar o frame atual para Color. Verifique se a agulha está sobre um clipe visível e se há permissão de escrita em: ' +
          refsDir
      );
    }

    let dataUrl = '';
    try {
      let img = nativeImage.createFromPath(caminhoPng);
      if (!img || img.isEmpty()) {
        img = nativeImage.createFromBuffer(fs.readFileSync(caminhoPng));
      }
      if (img && !img.isEmpty()) {
        const jpegBuffer = img.toJPEG(94);
        if (jpegBuffer && jpegBuffer.length > 0) {
          dataUrl = 'data:image/jpeg;base64,' + jpegBuffer.toString('base64');
        }
      }
    } catch (_imgErr) {
      // Fallback para leitura direta do PNG abaixo
    }

    if (!dataUrl) {
      const pngBase64 = fs.readFileSync(caminhoPng).toString('base64');
      dataUrl = 'data:image/png;base64,' + pngBase64;
    }

    return {
      ok: true,
      path: caminhoPng,
      dataUrl: dataUrl,
      timecode: timecode,
      clipName: clipName,
      pastaColor: pastaColor
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

function delayMs(ms) {
  return new Promise(function (resolvePromise) {
    setTimeout(resolvePromise, ms);
  });
}

function clampNum(v, minVal, maxVal) {
  const n = Number(v);
  if (isNaN(n)) return minVal;
  return n < minVal ? minVal : n > maxVal ? maxVal : n;
}

/**
 * Calcula os parâmetros matemáticos compartilhados do Mist 3-Bandas em Espaço Linear
 * calibrados 1:1 com `aplicarMistCanvas` do color_engine.js (sombras preservadas via GlowKey,
 * Core em modo Normal sem lavar pretos, raios de blur proporcionais à força e Halation em Linear).
 */
function computeMistMathParams(mistParams) {
  const raw = mistParams && typeof mistParams === 'object' ? mistParams : {};
  const strength = clampNum(raw.strength, 0.0, 1.0);
  const warmth = clampNum(raw.warmth, -1.0, 1.0);
  const halation = clampNum(raw.halation, 0.0, 1.0);
  const hasHalation = halation > 0.001;

  // Tingimento idêntico ao preview (color_engine.js): quente âmbar (+) ou frio ciano (-)
  const haloGainR = (warmth >= 0 ? 1.0 + warmth * 0.28 : 1.0 + warmth * 0.26).toFixed(4);
  const haloGainG = (warmth >= 0 ? 1.0 + warmth * 0.06 : 1.0 - warmth * 0.05).toFixed(4);
  const haloGainB = (warmth >= 0 ? 1.0 - warmth * 0.30 : 1.0 - warmth * 0.28).toFixed(4);

  // Raios de blur proporcionais à intensidade (reduzindo força, o halo/bloom também encolhem)
  const coreBlur = (1.4 + strength * 2.2).toFixed(2);
  const haloBlur = (6.5 + strength * 11.5).toFixed(2);
  const bloomBlur = (18.0 + strength * 28.0).toFixed(2);
  const halBlur = (4.5 + halation * 8.0).toFixed(2);

  // Blends calibrados em Espaço Linear (Core em Normal; Halo/Bloom/Halation em Screen sobre highlights isolados)
  const blendCore = clampNum(strength * 0.22, 0.0, 0.26).toFixed(4);
  const blendHalo = clampNum(strength * 0.42, 0.0, 0.54).toFixed(4);
  const blendBloom = clampNum(strength * 0.22, 0.0, 0.28).toFixed(4);
  const blendHalation = clampNum(halation * (0.42 + strength * 0.28), 0.0, 0.78).toFixed(4);

  return {
    strength,
    warmth,
    halation,
    hasHalation,
    haloGainR,
    haloGainG,
    haloGainB,
    coreBlur,
    haloBlur,
    bloomBlur,
    halBlur,
    blendCore,
    blendHalo,
    blendBloom,
    blendHalation
  };
}

/**
 * Gera o miolo Lua que constrói os nós nativos LancaMist_* em uma composição `c` já carregada.
 */
function buildMistLuaCore(mistParams) {
  const p = computeMistMathParams(mistParams);

  const lines = [
    'c:Lock()',
    'c:StartUndo("Lanca AI Mist")',
    'local okExec, errExec = pcall(function()',
    '  local mi = c:FindTool("MediaIn1")',
    '  local mo = c:FindTool("MediaOut1")',
    '  if not mi or not mo then error("MediaIn1 ou MediaOut1 ausente na composicao") end',
    '',
    '  -- Se ja existir uma cadeia LancaMist_ antiga, restaura a entrada upstream antes de remover',
    '  local oldLinIn = c:FindTool("LancaMist_LinIn")',
    '  if oldLinIn and oldLinIn.Input then',
    '    local oldUp = oldLinIn.Input:GetConnectedOutput()',
    '    if oldUp and mo.Input then',
    '      local upTool = oldUp:GetTool()',
    '      local upName = upTool and upTool:GetAttrs("TOOLS_Name") or ""',
    '      if string.sub(upName, 1, 10) ~= "LancaMist_" then',
    '        mo.Input:ConnectTo(oldUp)',
    '      end',
    '    end',
    '  end',
    '',
    '  -- Remove todos os nos antigos com prefixo LancaMist_ para permitir reajustar sem duplicar',
    '  local allTools = c:GetToolList(false) or {}',
    '  local toDelete = {}',
    '  for _, t in pairs(allTools) do',
    '    local tName = t and t:GetAttrs("TOOLS_Name") or ""',
    '    if string.sub(tName, 1, 10) == "LancaMist_" then',
    '      table.insert(toDelete, t)',
    '    end',
    '  end',
    '  for _, t in ipairs(toDelete) do',
    '    t:Delete()',
    '  end',
    '',
    '  -- Captura o que estava ligado antes em MediaOut1 (ou fallback para MediaIn1.Output)',
    '  local prevOut = nil',
    '  if mo.Input then',
    '    prevOut = mo.Input:GetConnectedOutput()',
    '  end',
    '  if not prevOut then',
    '    prevOut = mi.Output',
    '  end',
    '',
    '  -- Calcula posicao base no Flow para organizar os nos de forma limpa',
    '  local bx, by = 1, 0',
    '  local flow = c.CurrentFrame and c.CurrentFrame.FlowView',
    '  if flow then',
    '    local okPos, px, py = pcall(function() return flow:GetPos(mi) end)',
    '    if okPos and px and py then',
    '      bx = px + 2',
    '      by = py',
    '    end',
    '  end',
    '',
    '  local function makeNode(regId, name, dx, dy)',
    '    local node = c:AddTool(regId, bx + dx, by + dy)',
    '    if node then',
    '      node:SetAttrs({ TOOLS_Name = name, TOOLB_NameSet = true })',
    '    end',
    '    return node',
    '  end',
    '',
    '  -- 1) Entrada para Espaco Linear (RemoveGamma = 1)',
    '  local linIn = makeNode("GamutConvert", "LancaMist_LinIn", 0, 0)',
    '  linIn.SourceSpace = "sRGB"',
    '  linIn.RemoveGamma = 1',
    '  linIn.OutputSpace = "sRGB"',
    '  linIn.AddGamma = 0',
    '  linIn.Input:ConnectTo(prevOut)',
    '',
    '  -- 2) Core (micro-difusao otica em modo Normal para suavizar textura sem lavar pretos)',
    '  local blurCore = makeNode("Blur", "LancaMist_Core", 2, -1)',
    '  blurCore.Filter = "Fast Gaussian"',
    '  blurCore.XBlurSize = ' + p.coreBlur,
    '  blurCore.Input:ConnectTo(linIn.Output)',
    '',
    '  -- 3) Isolamento de Medias/Altas Luzes em Linear (Low=0.12 ~= 0.38 sRGB) + Tingimento Warmth',
    '  local glowKey = makeNode("BrightnessContrast", "LancaMist_GlowKey", 1, 0.5)',
    '  glowKey.Low = 0.12',
    '  glowKey.High = 0.82',
    '  glowKey.Gamma = 0.62',
    '  glowKey.ClipBlack = 1',
    '  glowKey.ClipWhite = 0',
    '  glowKey.Input:ConnectTo(linIn.Output)',
    '',
    '  local haloColor = makeNode("ColorGain", "LancaMist_HaloColor", 2, 0.5)',
    '  haloColor.GainRed = ' + p.haloGainR,
    '  haloColor.GainGreen = ' + p.haloGainG,
    '  haloColor.GainBlue = ' + p.haloGainB,
    '  haloColor.Input:ConnectTo(glowKey.Output)',
    '',
    '  local blurHalo = makeNode("Blur", "LancaMist_Halo", 3, 0)',
    '  blurHalo.Filter = "Fast Gaussian"',
    '  blurHalo.XBlurSize = ' + p.haloBlur,
    '  blurHalo.Input:ConnectTo(haloColor.Output)',
    '',
    '  local blurBloom = makeNode("Blur", "LancaMist_Bloom", 3, 1)',
    '  blurBloom.Filter = "Fast Gaussian"',
    '  blurBloom.XBlurSize = ' + p.bloomBlur,
    '  blurBloom.Input:ConnectTo(haloColor.Output)',
    '',
    '  -- 4) Combinacao em serie: Core (Normal) + Halo (Screen) + Bloom (Screen)',
    '  local mergeCore = makeNode("Merge", "LancaMist_MergeCore", 4, -1)',
    '  mergeCore.ApplyMode = "Normal"',
    '  mergeCore.PerformDepthMerge = 0',
    '  mergeCore.Blend = ' + p.blendCore,
    '  mergeCore.Background:ConnectTo(linIn.Output)',
    '  mergeCore.Foreground:ConnectTo(blurCore.Output)',
    '',
    '  local mergeHalo = makeNode("Merge", "LancaMist_MergeHalo", 5, 0)',
    '  mergeHalo.ApplyMode = "Screen"',
    '  mergeHalo.PerformDepthMerge = 0',
    '  mergeHalo.Blend = ' + p.blendHalo,
    '  mergeHalo.Background:ConnectTo(mergeCore.Output)',
    '  mergeHalo.Foreground:ConnectTo(blurHalo.Output)',
    '',
    '  local mergeBloom = makeNode("Merge", "LancaMist_MergeBloom", 6, 1)',
    '  mergeBloom.ApplyMode = "Screen"',
    '  mergeBloom.PerformDepthMerge = 0',
    '  mergeBloom.Blend = ' + p.blendBloom,
    '  mergeBloom.Background:ConnectTo(mergeHalo.Output)',
    '  mergeBloom.Foreground:ConnectTo(blurBloom.Output)',
    '',
    '  local lastNode = mergeBloom'
  ];

  if (p.hasHalation) {
    lines.push(
      '',
      '  -- 5) Ramo opcional de Halation Vermelha nos picos especulares (Low=0.48 ~= 0.72 sRGB)',
      '  local halKey = makeNode("BrightnessContrast", "LancaMist_HalKey", 2, 2)',
      '  halKey.Low = 0.48',
      '  halKey.High = 0.98',
      '  halKey.Gamma = 0.70',
      '  halKey.ClipBlack = 1',
      '  halKey.ClipWhite = 0',
      '  halKey.Input:ConnectTo(linIn.Output)',
      '',
      '  local halBlur = makeNode("Blur", "LancaMist_HalBlur", 3, 2)',
      '  halBlur.Filter = "Fast Gaussian"',
      '  halBlur.XBlurSize = ' + p.halBlur,
      '  halBlur.Input:ConnectTo(halKey.Output)',
      '',
      '  local halTint = makeNode("ColorGain", "LancaMist_HalTint", 4, 2)',
      '  halTint.GainRed = 1.48',
      '  halTint.GainGreen = 0.36',
      '  halTint.GainBlue = 0.05',
      '  halTint.Input:ConnectTo(halBlur.Output)',
      '',
      '  local mergeHal = makeNode("Merge", "LancaMist_MergeHal", 7, 1)',
      '  mergeHal.ApplyMode = "Screen"',
      '  mergeHal.PerformDepthMerge = 0',
      '  mergeHal.Blend = ' + p.blendHalation,
      '  mergeHal.Background:ConnectTo(mergeBloom.Output)',
      '  mergeHal.Foreground:ConnectTo(halTint.Output)',
      '',
      '  lastNode = mergeHal'
    );
  }

  lines.push(
    '',
    '  -- 6) Saida devolvendo gamma original (AddGamma = 1) ligada em MediaOut1',
    '  local linOut = makeNode("GamutConvert", "LancaMist_LinOut", 8, 0)',
    '  linOut.SourceSpace = "sRGB"',
    '  linOut.RemoveGamma = 0',
    '  linOut.OutputSpace = "sRGB"',
    '  linOut.AddGamma = 1',
    '  linOut.Input:ConnectTo(lastNode.Output)',
    '',
    '  mo.Input:ConnectTo(linOut.Output)',
    'end)',
    'c:EndUndo(true)',
    'c:Unlock()'
  );

  return lines.join('\n');
}

/**
 * Monta o script Lua para execução direta via comp.Execute(luaCode).
 */
function buildMistFusionLua(mistParams) {
  return [
    'local c = comp or (fusion and fusion:GetCurrentComp())',
    'if not c then return end',
    buildMistLuaCore(mistParams)
  ].join('\n');
}

/**
 * Monta o script Lua standalone para execução via fuscript.exe (Blackmagic native scripting engine).
 */
function buildMistFuscriptLua(mistParams) {
  return [
    'local res = bmd and bmd.scriptapp and bmd.scriptapp("Resolve") or nil',
    'local fu = (bmd and bmd.scriptapp and bmd.scriptapp("Fusion")) or (res and res:Fusion()) or nil',
    'local function grabComp()',
    '  local c = nil',
    '  if res then',
    '    local pm = res:GetProjectManager()',
    '    local proj = pm and pm:GetCurrentProject()',
    '    local tl = proj and proj:GetCurrentTimeline()',
    '    local clip = tl and tl:GetCurrentVideoItem()',
    '    if clip then',
    '      local cnt = clip:GetFusionCompCount() or 0',
    '      if cnt > 0 then',
    '        c = clip:GetFusionCompByIndex(cnt)',
    '      else',
    '        c = clip:AddFusionComp()',
    '      end',
    '    end',
    '  end',
    '  if not c and fu then c = fu:GetCurrentComp() end',
    '  if not c and fu and fu.GetCompList then',
    '    local list = fu:GetCompList() or {}',
    '    for _, item in pairs(list) do',
    '      if item then c = item break end',
    '    end',
    '  end',
    '  return c',
    'end',
    'local c = grabComp()',
    'if (not c) or (not c:FindTool("MediaIn1")) or (not c:FindTool("MediaOut1")) then',
    '  if res and res.OpenPage then res:OpenPage("fusion") end',
    '  for _i = 1, 8 do',
    '    if bmd and bmd.wait then bmd.wait(0.25) end',
    '    if res and not fu then fu = res:Fusion() end',
    '    c = grabComp()',
    '    if c and c:FindTool("MediaIn1") and c:FindTool("MediaOut1") then break end',
    '  end',
    'end',
    'if not c then',
    '  print("LANCA_MIST_ERR:fuscript nao conseguiu conectar a uma composicao Fusion ativa")',
    '  return',
    'end',
    buildMistLuaCore(mistParams),
    'if not okExec then',
    '  print("LANCA_MIST_ERR:" .. tostring(errExec))',
    '  return',
    'end',
    'if c:FindTool("LancaMist_LinIn") and c:FindTool("LancaMist_LinOut") then',
    '  print("LANCA_MIST_OK")',
    'else',
    '  print("LANCA_MIST_ERR:Nos LancaMist_LinIn/LancaMist_LinOut nao encontrados apos execucao")',
    'end'
  ].join('\n');
}

/**
 * Encontra o índice do caractere `}` correspondente ao `{` em `openIdx`,
 * respeitando strings Lua ("..." / '...') e comentários (-- ...).
 */
function findMatchingLuaBrace(text, openIdx) {
  let depth = 0;
  let inQuote = '';
  let inLineComment = false;

  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    const next = i + 1 < text.length ? text[i + 1] : '';

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }

    if (inQuote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === inQuote) {
        inQuote = '';
      }
      continue;
    }

    if (ch === '-' && next === '-') {
      inLineComment = true;
      i++;
      continue;
    }

    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }

    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

/**
 * Extrai entradas de nível 1 dentro de um bloco Lua `{ ... }`:
 * retorna array de `{ name, typeName, start, end, raw }` relativo ao texto completo.
 */
function parseTopLevelLuaEntries(text, blockOpenIdx, blockCloseIdx) {
  const entries = [];
  let i = blockOpenIdx + 1;

  while (i < blockCloseIdx) {
    // Pula espaços, vírgulas e comentários
    while (i < blockCloseIdx) {
      const ch = text[i];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === ',') {
        i++;
        continue;
      }
      if (ch === '-' && text[i + 1] === '-') {
        while (i < blockCloseIdx && text[i] !== '\n') i++;
        continue;
      }
      break;
    }
    if (i >= blockCloseIdx) break;

    const entryStart = i;
    const slice = text.slice(i, blockCloseIdx);
    const headerMatch = slice.match(
      /^(?:\["([^"]+)"\]|([A-Za-z_][A-Za-z0-9_]*))\s*=\s*([A-Za-z_][A-Za-z0-9_.]*)\s*(?:\(\s*\)\s*)?\{/
    );
    if (headerMatch) {
      const entryName = headerMatch[1] || headerMatch[2];
      const braceIdx = i + headerMatch[0].length - 1;
      const closeIdx = findMatchingLuaBrace(text, braceIdx);
      if (closeIdx === -1 || closeIdx > blockCloseIdx) break;
      let entryEnd = closeIdx + 1;
      while (entryEnd < blockCloseIdx && (text[entryEnd] === ' ' || text[entryEnd] === '\t')) entryEnd++;
      if (entryEnd < blockCloseIdx && text[entryEnd] === ',') entryEnd++;
      entries.push({
        name: entryName,
        typeName: headerMatch[3],
        start: entryStart,
        end: entryEnd,
        braceStart: braceIdx,
        braceEnd: closeIdx,
        raw: text.slice(entryStart, entryEnd)
      });
      i = entryEnd;
      continue;
    }

    // Caso seja atribuição genérica (ex: Key = { ... } ou ["Key"] = { ... })
    const genericBrace = slice.match(/^(?:\["([^"]+)"\]|([A-Za-z_][A-Za-z0-9_]*))\s*=\s*\{/);
    if (genericBrace) {
      const entryName = genericBrace[1] || genericBrace[2];
      const braceIdx = i + genericBrace[0].length - 1;
      const closeIdx = findMatchingLuaBrace(text, braceIdx);
      if (closeIdx === -1 || closeIdx > blockCloseIdx) break;
      let entryEnd = closeIdx + 1;
      if (entryEnd < blockCloseIdx && text[entryEnd] === ',') entryEnd++;
      entries.push({
        name: entryName,
        typeName: '',
        start: entryStart,
        end: entryEnd,
        braceStart: braceIdx,
        braceEnd: closeIdx,
        raw: text.slice(entryStart, entryEnd)
      });
      i = entryEnd;
      continue;
    }

    // Avança até a próxima linha caso exista alguma entrada simples não-tabela
    const nextNl = text.indexOf('\n', i);
    if (nextNl === -1 || nextNl >= blockCloseIdx) break;
    i = nextNl + 1;
  }

  return entries;
}

/**
 * Extrai SourceOp e Source do bloco `Input = Input { ... }` de um tool Lua.
 */
function extractToolInputConnection(toolText) {
  const m = toolText.match(
    /\bInput\s*=\s*Input\s*\{[\s\S]*?SourceOp\s*=\s*"([^"]+)"[\s\S]*?Source\s*=\s*"([^"]+)"[\s\S]*?\}/
  );
  if (m) {
    return { sourceOp: m[1], source: m[2] };
  }
  return null;
}

/**
 * Atualiza (ou insere) o `Input = Input { SourceOp = targetOp, Source = targetOut, }`
 * dentro do bloco MediaOut1 preservando todos os demais campos (Index, ViewInfo, etc.).
 */
function rewireMediaOutText(mediaOutText, outX, outY, targetOp, targetOut) {
  const srcOp = targetOp || 'LancaMist_LinOut';
  const srcOut = targetOut || 'Output';
  let updated = mediaOutText;
  const inputsMatch = updated.match(/\bInputs\s*=\s*\{/);
  if (!inputsMatch) {
    const firstBrace = updated.indexOf('{');
    if (firstBrace === -1) return updated;
    updated =
      updated.slice(0, firstBrace + 1) +
      '\n\t\t\tInputs = {\n\t\t\t\tInput = Input {\n\t\t\t\t\tSourceOp = "' +
      srcOp +
      '",\n\t\t\t\t\tSource = "' +
      srcOut +
      '",\n\t\t\t\t},\n\t\t\t},' +
      updated.slice(firstBrace + 1);
  } else {
    const inputsOpen = inputsMatch.index + inputsMatch[0].length - 1;
    const inputsClose = findMatchingLuaBrace(updated, inputsOpen);
    if (inputsClose !== -1) {
      const subEntries = parseTopLevelLuaEntries(updated, inputsOpen, inputsClose);
      const inputEntry = subEntries.find(function (e) {
        return e.name === 'Input';
      });

      const replacement =
        'Input = Input {\n\t\t\t\t\tSourceOp = "' +
        srcOp +
        '",\n\t\t\t\t\tSource = "' +
        srcOut +
        '",\n\t\t\t\t},';

      if (inputEntry) {
        updated =
          updated.slice(0, inputEntry.start) +
          replacement +
          updated.slice(inputEntry.end);
      } else {
        updated =
          updated.slice(0, inputsOpen + 1) +
          '\n\t\t\t\t' +
          replacement +
          updated.slice(inputsOpen + 1);
      }
    }
  }

  // Posiciona o MediaOut1 à direita da cadeia LancaMist_* para grafo limpo no Fusion
  if (Number.isFinite(outX) && Number.isFinite(outY)) {
    updated = updated.replace(
      /Pos\s*=\s*\{\s*-?[\d.]+\s*,\s*-?[\d.]+\s*\}/,
      'Pos = { ' + outX + ', ' + outY + ' }'
    );
  }

  return updated;
}

/**
 * Gera os blocos Lua dos nós LancaMist_* para inserção direta em `Tools = ordered() { ... }` de um arquivo .comp.
 * Calibrado 1:1 com o preview do color_engine.js (GlowKey em Linear para preservar sombras + Core Normal).
 */
function buildMistCompToolBlocks(mistParams, upstreamOp, upstreamOut, baseX, baseY) {
  const p = computeMistMathParams(mistParams);
  const bx = Number.isFinite(baseX) ? baseX : 165;
  const by = Number.isFinite(baseY) ? baseY : 49.5;
  const stepX = 110;
  const stepY = 55;
  const lastNode = p.hasHalation ? 'LancaMist_MergeHal' : 'LancaMist_MergeBloom';

  const blocks = [
    `\t\tLancaMist_LinIn = GamutConvert {
\t\t\tInputs = {
\t\t\t\tSourceSpace = Input { Value = FuID { "sRGB" }, },
\t\t\t\tRemoveGamma = Input { Value = 1, },
\t\t\t\tOutputSpace = Input { Value = FuID { "sRGB" }, },
\t\t\t\tAddGamma = Input { Value = 0, },
\t\t\t\tInput = Input {
\t\t\t\t\tSourceOp = "${upstreamOp}",
\t\t\t\t\tSource = "${upstreamOut}",
\t\t\t\t},
\t\t\t},
\t\t\tViewInfo = OperatorInfo { Pos = { ${bx}, ${by} } },
\t\t},`,
    `\t\tLancaMist_Core = Blur {
\t\t\tInputs = {
\t\t\t\tFilter = Input { Value = FuID { "Fast Gaussian" }, },
\t\t\t\tXBlurSize = Input { Value = ${p.coreBlur}, },
\t\t\t\tInput = Input {
\t\t\t\t\tSourceOp = "LancaMist_LinIn",
\t\t\t\t\tSource = "Output",
\t\t\t\t},
\t\t\t},
\t\t\tViewInfo = OperatorInfo { Pos = { ${bx + stepX * 2}, ${by - stepY} } },
\t\t},`,
    `\t\tLancaMist_GlowKey = BrightnessContrast {
\t\t\tInputs = {
\t\t\t\tLow = Input { Value = 0.12, },
\t\t\t\tHigh = Input { Value = 0.82, },
\t\t\t\tGamma = Input { Value = 0.62, },
\t\t\t\tClipBlack = Input { Value = 1, },
\t\t\t\tClipWhite = Input { Value = 0, },
\t\t\t\tInput = Input {
\t\t\t\t\tSourceOp = "LancaMist_LinIn",
\t\t\t\t\tSource = "Output",
\t\t\t\t},
\t\t\t},
\t\t\tViewInfo = OperatorInfo { Pos = { ${bx + stepX}, ${by + stepY * 0.5} } },
\t\t},`,
    `\t\tLancaMist_HaloColor = ColorGain {
\t\t\tInputs = {
\t\t\t\tGainRed = Input { Value = ${p.haloGainR}, },
\t\t\t\tGainGreen = Input { Value = ${p.haloGainG}, },
\t\t\t\tGainBlue = Input { Value = ${p.haloGainB}, },
\t\t\t\tInput = Input {
\t\t\t\t\tSourceOp = "LancaMist_GlowKey",
\t\t\t\t\tSource = "Output",
\t\t\t\t},
\t\t\t},
\t\t\tViewInfo = OperatorInfo { Pos = { ${bx + stepX * 2}, ${by + stepY * 0.5} } },
\t\t},`,
    `\t\tLancaMist_Halo = Blur {
\t\t\tInputs = {
\t\t\t\tFilter = Input { Value = FuID { "Fast Gaussian" }, },
\t\t\t\tXBlurSize = Input { Value = ${p.haloBlur}, },
\t\t\t\tInput = Input {
\t\t\t\t\tSourceOp = "LancaMist_HaloColor",
\t\t\t\t\tSource = "Output",
\t\t\t\t},
\t\t\t},
\t\t\tViewInfo = OperatorInfo { Pos = { ${bx + stepX * 3}, ${by} } },
\t\t},`,
    `\t\tLancaMist_Bloom = Blur {
\t\t\tInputs = {
\t\t\t\tFilter = Input { Value = FuID { "Fast Gaussian" }, },
\t\t\t\tXBlurSize = Input { Value = ${p.bloomBlur}, },
\t\t\t\tInput = Input {
\t\t\t\t\tSourceOp = "LancaMist_HaloColor",
\t\t\t\t\tSource = "Output",
\t\t\t\t},
\t\t\t},
\t\t\tViewInfo = OperatorInfo { Pos = { ${bx + stepX * 3}, ${by + stepY} } },
\t\t},`,
    `\t\tLancaMist_MergeCore = Merge {
\t\t\tInputs = {
\t\t\t\tBlend = Input { Value = ${p.blendCore}, },
\t\t\t\tBackground = Input {
\t\t\t\t\tSourceOp = "LancaMist_LinIn",
\t\t\t\t\tSource = "Output",
\t\t\t\t},
\t\t\t\tForeground = Input {
\t\t\t\t\tSourceOp = "LancaMist_Core",
\t\t\t\t\tSource = "Output",
\t\t\t\t},
\t\t\t\tApplyMode = Input { Value = FuID { "Normal" }, },
\t\t\t\tPerformDepthMerge = Input { Value = 0, },
\t\t\t},
\t\t\tViewInfo = OperatorInfo { Pos = { ${bx + stepX * 4}, ${by - stepY} } },
\t\t},`,
    `\t\tLancaMist_MergeHalo = Merge {
\t\t\tInputs = {
\t\t\t\tBlend = Input { Value = ${p.blendHalo}, },
\t\t\t\tBackground = Input {
\t\t\t\t\tSourceOp = "LancaMist_MergeCore",
\t\t\t\t\tSource = "Output",
\t\t\t\t},
\t\t\t\tForeground = Input {
\t\t\t\t\tSourceOp = "LancaMist_Halo",
\t\t\t\t\tSource = "Output",
\t\t\t\t},
\t\t\t\tApplyMode = Input { Value = FuID { "Screen" }, },
\t\t\t\tPerformDepthMerge = Input { Value = 0, },
\t\t\t},
\t\t\tViewInfo = OperatorInfo { Pos = { ${bx + stepX * 5}, ${by} } },
\t\t},`,
    `\t\tLancaMist_MergeBloom = Merge {
\t\t\tInputs = {
\t\t\t\tBlend = Input { Value = ${p.blendBloom}, },
\t\t\t\tBackground = Input {
\t\t\t\t\tSourceOp = "LancaMist_MergeHalo",
\t\t\t\t\tSource = "Output",
\t\t\t\t},
\t\t\t\tForeground = Input {
\t\t\t\t\tSourceOp = "LancaMist_Bloom",
\t\t\t\t\tSource = "Output",
\t\t\t\t},
\t\t\t\tApplyMode = Input { Value = FuID { "Screen" }, },
\t\t\t\tPerformDepthMerge = Input { Value = 0, },
\t\t\t},
\t\t\tViewInfo = OperatorInfo { Pos = { ${bx + stepX * 6}, ${by + stepY} } },
\t\t},`
  ];

  if (p.hasHalation) {
    blocks.push(
      `\t\tLancaMist_HalKey = BrightnessContrast {
\t\t\tInputs = {
\t\t\t\tLow = Input { Value = 0.48, },
\t\t\t\tHigh = Input { Value = 0.98, },
\t\t\t\tGamma = Input { Value = 0.70, },
\t\t\t\tClipBlack = Input { Value = 1, },
\t\t\t\tClipWhite = Input { Value = 0, },
\t\t\t\tInput = Input {
\t\t\t\t\tSourceOp = "LancaMist_LinIn",
\t\t\t\t\tSource = "Output",
\t\t\t\t},
\t\t\t},
\t\t\tViewInfo = OperatorInfo { Pos = { ${bx + stepX}, ${by + stepY * 2} } },
\t\t},`,
      `\t\tLancaMist_HalBlur = Blur {
\t\t\tInputs = {
\t\t\t\tFilter = Input { Value = FuID { "Fast Gaussian" }, },
\t\t\t\tXBlurSize = Input { Value = ${p.halBlur}, },
\t\t\t\tInput = Input {
\t\t\t\t\tSourceOp = "LancaMist_HalKey",
\t\t\t\t\tSource = "Output",
\t\t\t\t},
\t\t\t},
\t\t\tViewInfo = OperatorInfo { Pos = { ${bx + stepX * 2}, ${by + stepY * 2} } },
\t\t},`,
      `\t\tLancaMist_HalTint = ColorGain {
\t\t\tInputs = {
\t\t\t\tGainRed = Input { Value = 1.48, },
\t\t\t\tGainGreen = Input { Value = 0.36, },
\t\t\t\tGainBlue = Input { Value = 0.05, },
\t\t\t\tInput = Input {
\t\t\t\t\tSourceOp = "LancaMist_HalBlur",
\t\t\t\t\tSource = "Output",
\t\t\t\t},
\t\t\t},
\t\t\tViewInfo = OperatorInfo { Pos = { ${bx + stepX * 3}, ${by + stepY * 2} } },
\t\t},`,
      `\t\tLancaMist_MergeHal = Merge {
\t\t\tInputs = {
\t\t\t\tBlend = Input { Value = ${p.blendHalation}, },
\t\t\t\tBackground = Input {
\t\t\t\t\tSourceOp = "LancaMist_MergeBloom",
\t\t\t\t\tSource = "Output",
\t\t\t\t},
\t\t\t\tForeground = Input {
\t\t\t\t\tSourceOp = "LancaMist_HalTint",
\t\t\t\t\tSource = "Output",
\t\t\t\t},
\t\t\t\tApplyMode = Input { Value = FuID { "Screen" }, },
\t\t\t\tPerformDepthMerge = Input { Value = 0, },
\t\t\t},
\t\t\tViewInfo = OperatorInfo { Pos = { ${bx + stepX * 7}, ${by + stepY} } },
\t\t},`
    );
  }

  blocks.push(
    `\t\tLancaMist_LinOut = GamutConvert {
\t\t\tInputs = {
\t\t\t\tSourceSpace = Input { Value = FuID { "sRGB" }, },
\t\t\t\tRemoveGamma = Input { Value = 0, },
\t\t\t\tOutputSpace = Input { Value = FuID { "sRGB" }, },
\t\t\t\tAddGamma = Input { Value = 1, },
\t\t\t\tInput = Input {
\t\t\t\t\tSourceOp = "${lastNode}",
\t\t\t\t\tSource = "Output",
\t\t\t\t},
\t\t\t},
\t\t\tViewInfo = OperatorInfo { Pos = { ${bx + stepX * 8}, ${by} } },
\t\t},`
  );

  return blocks.join('\n');
}

/**
 * Modifica o texto de um arquivo `.comp` exportado do DaVinci Resolve inserindo a cadeia
 * `LancaMist_*` antes do `MediaOut1`, preservando intactos o `MediaIn1` (MediaID real do clipe)
 * e quaisquer nós anteriores do usuário.
 */
function patchFusionCompWithMist(compText, mistParams) {
  const toolsMatch = compText.match(/\bTools\s*=\s*(?:ordered\s*\(\s*\)\s*)?\{/);
  if (!toolsMatch) {
    throw new Error('Arquivo .comp exportado não contém o bloco Tools.');
  }

  const toolsOpen = toolsMatch.index + toolsMatch[0].length - 1;
  const toolsClose = findMatchingLuaBrace(compText, toolsOpen);
  if (toolsClose === -1) {
    throw new Error('Bloco Tools malformado no arquivo .comp exportado.');
  }

  const tools = parseTopLevelLuaEntries(compText, toolsOpen, toolsClose);
  const mediaOut = tools.find(function (t) {
    return t.name === 'MediaOut1';
  });
  if (!mediaOut) {
    throw new Error('MediaOut1 não encontrado no arquivo .comp exportado do clipe.');
  }

  const mediaIn = tools.find(function (t) {
    return t.name === 'MediaIn1';
  });
  const oldLinIn = tools.find(function (t) {
    return t.name === 'LancaMist_LinIn';
  });

  // Descobre quem alimentava o MediaOut1 (ou a entrada anterior da cadeia LancaMist_ antiga)
  let upstream = null;
  const moConn = extractToolInputConnection(mediaOut.raw);
  if (moConn && moConn.sourceOp && !moConn.sourceOp.startsWith('LancaMist_')) {
    upstream = moConn;
  } else if (oldLinIn) {
    const oldConn = extractToolInputConnection(oldLinIn.raw);
    if (oldConn && oldConn.sourceOp && !oldConn.sourceOp.startsWith('LancaMist_')) {
      upstream = oldConn;
    }
  }
  if (!upstream) {
    upstream = {
      sourceOp: mediaIn ? 'MediaIn1' : (moConn ? moConn.sourceOp : 'MediaIn1'),
      source: 'Output'
    };
  }

  // Descobre posição base a partir de MediaIn1
  let baseX = 165;
  let baseY = 49.5;
  if (mediaIn) {
    const posMatch = mediaIn.raw.match(/Pos\s*=\s*\{\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\}/);
    if (posMatch) {
      baseX = Number(posMatch[1]) + 165;
      baseY = Number(posMatch[2]);
    }
  }

  // Reconstrói o bloco Tools mantendo todos os nós não-LancaMist_ e religando MediaOut1
  const keptBlocks = [];
  for (let i = 0; i < tools.length; i++) {
    const t = tools[i];
    if (t.name.startsWith('LancaMist_')) {
      continue;
    }
    if (t.name === 'MediaOut1') {
      continue;
    }
    let cleanRaw = t.raw.trim();
    if (!cleanRaw.endsWith(',')) cleanRaw += ',';
    keptBlocks.push('\t\t' + cleanRaw);
  }

  const mistBlocks = buildMistCompToolBlocks(
    mistParams,
    upstream.sourceOp,
    upstream.source,
    baseX,
    baseY
  );

  let patchedMediaOut = rewireMediaOutText(
    mediaOut.raw,
    baseX + 110 * 9,
    baseY,
    'LancaMist_LinOut',
    'Output'
  ).trim();
  if (!patchedMediaOut.endsWith(',')) patchedMediaOut += ',';

  const newToolsInner =
    '\n' +
    (keptBlocks.length ? keptBlocks.join('\n') + '\n' : '') +
    mistBlocks +
    '\n\t\t' +
    patchedMediaOut +
    '\n\t';

  return compText.slice(0, toolsOpen + 1) + newToolsInner + compText.slice(toolsClose);
}

/**
 * Remove todos os nós `LancaMist_*` de um arquivo `.comp` exportado, religando `MediaOut1`
 * diretamente à entrada anterior (`LancaMist_LinIn.Input` ou `MediaIn1`).
 * Retorna `{ hadMist, onlyMistComp, cleanedCompText }`.
 */
function stripMistFromCompText(compText) {
  const toolsMatch = compText.match(/\bTools\s*=\s*(?:ordered\s*\(\s*\)\s*)?\{/);
  if (!toolsMatch) {
    return { hadMist: false, onlyMistComp: false, cleanedCompText: compText };
  }

  const toolsOpen = toolsMatch.index + toolsMatch[0].length - 1;
  const toolsClose = findMatchingLuaBrace(compText, toolsOpen);
  if (toolsClose === -1) {
    return { hadMist: false, onlyMistComp: false, cleanedCompText: compText };
  }

  const tools = parseTopLevelLuaEntries(compText, toolsOpen, toolsClose);
  const mistTools = tools.filter(function (t) {
    return t.name.startsWith('LancaMist_');
  });
  if (mistTools.length === 0) {
    return { hadMist: false, onlyMistComp: false, cleanedCompText: compText };
  }

  const customUserTools = tools.filter(function (t) {
    return t.name !== 'MediaIn1' && t.name !== 'MediaOut1' && !t.name.startsWith('LancaMist_');
  });

  const mediaOut = tools.find(function (t) {
    return t.name === 'MediaOut1';
  });
  const oldLinIn = tools.find(function (t) {
    return t.name === 'LancaMist_LinIn';
  });

  let upstream = null;
  if (oldLinIn) {
    const oldConn = extractToolInputConnection(oldLinIn.raw);
    if (oldConn && oldConn.sourceOp && !oldConn.sourceOp.startsWith('LancaMist_')) {
      upstream = oldConn;
    }
  }
  if (!upstream) {
    upstream = { sourceOp: 'MediaIn1', source: 'Output' };
  }

  const keptBlocks = [];
  for (let i = 0; i < tools.length; i++) {
    const t = tools[i];
    if (t.name.startsWith('LancaMist_') || t.name === 'MediaOut1') continue;
    let cleanRaw = t.raw.trim();
    if (!cleanRaw.endsWith(',')) cleanRaw += ',';
    keptBlocks.push('\t\t' + cleanRaw);
  }

  if (mediaOut) {
    let rewiredOut = rewireMediaOutText(
      mediaOut.raw,
      NaN,
      NaN,
      upstream.sourceOp,
      upstream.source
    ).trim();
    if (!rewiredOut.endsWith(',')) rewiredOut += ',';
    keptBlocks.push('\t\t' + rewiredOut);
  }

  const newToolsInner = '\n' + keptBlocks.join('\n') + '\n\t';
  const cleanedCompText =
    compText.slice(0, toolsOpen + 1) + newToolsInner + compText.slice(toolsClose);

  return {
    hadMist: true,
    onlyMistComp: customUserTools.length === 0,
    cleanedCompText: cleanedCompText
  };
}

/**
 * Localiza o executável oficial fuscript.exe do DaVinci Resolve no Windows.
 */
function findFuscriptExecutable() {
  const candidates = [
    path.join(
      process.env.PROGRAMFILES || 'C:\\Program Files',
      'Blackmagic Design',
      'DaVinci Resolve',
      'fuscript.exe'
    ),
    path.join(
      process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)',
      'Blackmagic Design',
      'DaVinci Resolve',
      'fuscript.exe'
    ),
    'C:\\Program Files\\Blackmagic Design\\DaVinci Resolve\\fuscript.exe'
  ];

  if (process.execPath) {
    const execDir = path.dirname(process.execPath);
    candidates.push(path.join(execDir, 'fuscript.exe'));
    candidates.push(path.join(execDir, '..', 'fuscript.exe'));
    candidates.push(path.join(execDir, '..', '..', 'fuscript.exe'));
  }

  for (let i = 0; i < candidates.length; i++) {
    const p = candidates[i];
    try {
      if (p && fs.existsSync(p)) {
        return p;
      }
    } catch (_err) {
      // Próximo candidato
    }
  }
  return '';
}

/**
 * Tenta obter um objeto Fusion Comp vivo a partir do TimelineItem (`clip`) ou de `res.Fusion()`.
 */
function tryGetLiveComp(res, clip) {
  // 1) Diretamente do TimelineItem (clip) — independe de res.Fusion()
  if (clip) {
    try {
      const cnt =
        typeof clip.GetFusionCompCount === 'function' ? Number(clip.GetFusionCompCount()) || 0 : 0;
      if (cnt > 0 && typeof clip.GetFusionCompByIndex === 'function') {
        const compFromClip = clip.GetFusionCompByIndex(cnt);
        if (compFromClip) return compFromClip;
      }
    } catch (_clipCompErr) {
      // Continua para próximos métodos
    }
  }

  // 2) Via res.Fusion()
  try {
    const fusion = typeof res.Fusion === 'function' ? res.Fusion() : null;
    if (fusion) {
      if (typeof fusion.GetCurrentComp === 'function') {
        const current = fusion.GetCurrentComp();
        if (current) return current;
      }
      if (fusion.CurrentComp) {
        return fusion.CurrentComp;
      }
      if (typeof fusion.GetCompList === 'function') {
        const list = fusion.GetCompList();
        if (Array.isArray(list) && list.length > 0 && list[0]) {
          return list[0];
        }
        if (list && typeof list === 'object') {
          const keys = Object.keys(list);
          for (let i = 0; i < keys.length; i++) {
            if (list[keys[i]]) return list[keys[i]];
          }
        }
      }
    }
  } catch (_fuErr) {
    // Segue
  }

  return null;
}

/**
 * Estratégia 1: Execução direta no objeto `comp` (via `comp.Execute(luaCode)`).
 */
async function tryInjectMistViaDirectComp(res, clip, mistParams) {
  let comp = tryGetLiveComp(res, clip);
  let mediaIn = comp && typeof comp.FindTool === 'function' ? comp.FindTool('MediaIn1') : null;
  let mediaOut = comp && typeof comp.FindTool === 'function' ? comp.FindTool('MediaOut1') : null;

  if (!comp || !mediaIn || !mediaOut) {
    if (typeof res.OpenPage === 'function') {
      res.OpenPage('fusion');
    }

    // Se o clipe ainda não possui composição Fusion, tenta inicializar uma
    if (clip && typeof clip.GetFusionCompCount === 'function' && typeof clip.AddFusionComp === 'function') {
      try {
        const cnt = Number(clip.GetFusionCompCount()) || 0;
        if (cnt === 0) {
          const added = clip.AddFusionComp();
          if (added) comp = added;
        }
      } catch (_addErr) {
        // Segue para o polling
      }
    }

    for (let tentativa = 0; tentativa < 6; tentativa++) {
      await delayMs(300);
      try {
        comp = tryGetLiveComp(res, clip);
        if (comp && typeof comp.FindTool === 'function') {
          mediaIn = comp.FindTool('MediaIn1');
          mediaOut = comp.FindTool('MediaOut1');
          if (mediaIn && mediaOut) break;
        }
      } catch (_pollErr) {
        // Próxima tentativa
      }
    }
  }

  if (!comp) {
    return { ok: false, reason: 'comp nulo via WorkflowIntegration' };
  }
  if (!mediaIn || !mediaOut) {
    return { ok: false, reason: 'MediaIn1/MediaOut1 ausentes no comp direto' };
  }
  if (typeof comp.Execute !== 'function') {
    return { ok: false, reason: 'comp.Execute indisponível no proxy Node.js' };
  }

  const luaCode = buildMistFusionLua(mistParams);
  comp.Execute(luaCode);
  await delayMs(250);

  let linIn = null;
  let linOut = null;
  try {
    linIn = comp.FindTool('LancaMist_LinIn');
    linOut = comp.FindTool('LancaMist_LinOut');
  } catch (_vErr) {
    linIn = null;
    linOut = null;
  }

  if (linIn && linOut) {
    return { ok: true, method: 'comp.Execute' };
  }
  return { ok: false, reason: 'comp.Execute não materializou LancaMist_LinIn/LancaMist_LinOut' };
}

/**
 * Estratégia 2: Execução nativa via fuscript.exe (engine Lua oficial da Blackmagic no Windows).
 */
async function tryInjectMistViaFuscript(mistParams) {
  const fuscriptPath = findFuscriptExecutable();
  if (!fuscriptPath) {
    return { ok: false, reason: 'fuscript.exe não localizado' };
  }

  const tempLuaPath = path.join(
    os.tmpdir(),
    'lanca_ai_mist_' + Date.now() + '_' + Math.floor(Math.random() * 10000) + '.lua'
  );

  try {
    fs.writeFileSync(tempLuaPath, buildMistFuscriptLua(mistParams), 'utf8');

    const result = await new Promise(function (resolveExec) {
      execFile(
        fuscriptPath,
        ['-l', 'lua', tempLuaPath],
        { timeout: 10000, windowsHide: true },
        function (err, stdout, stderr) {
          resolveExec({
            err: err,
            stdout: String(stdout || ''),
            stderr: String(stderr || '')
          });
        }
      );
    });

    if (result.stdout.includes('LANCA_MIST_OK')) {
      return { ok: true, method: 'fuscript.exe' };
    }

    const errMatch = result.stdout.match(/LANCA_MIST_ERR:([^\r\n]+)/);
    const reason = errMatch
      ? errMatch[1].trim()
      : (result.stderr || (result.err && result.err.message) || 'fuscript sem resposta LANCA_MIST_OK').trim();

    return { ok: false, reason: 'fuscript: ' + reason };
  } catch (err) {
    return {
      ok: false,
      reason: 'fuscript erro: ' + (err && err.message ? err.message : String(err))
    };
  } finally {
    try {
      if (fs.existsSync(tempLuaPath)) fs.unlinkSync(tempLuaPath);
    } catch (_cleanupErr) {
      // Ignora
    }
  }
}

/**
 * Estratégia 1 (PRINCIPAL · Zero-Flicker / 100% WorkflowIntegration.node):
 * Exporta o `.comp` real do clipe via `clip.ExportFusionComp()`, injeta os nós `LancaMist_*`
 * no bloco `Tools` preservando o `MediaIn1` (MediaID) original e reimporta com `clip.ImportFusionComp()`.
 * Funciona direto da página Color, mesmo quando `resolve.Fusion()` retorna nulo e com External Scripting desligado!
 */
async function tryInjectMistViaCompRoundTrip(res, clip, mistParams, stateFlags) {
  if (!clip) {
    return { ok: false, reason: 'clipe inválido' };
  }
  if (typeof clip.ExportFusionComp !== 'function' || typeof clip.ImportFusionComp !== 'function') {
    return { ok: false, reason: 'ExportFusionComp/ImportFusionComp indisponíveis no clipe' };
  }

  const stamp = Date.now() + '_' + Math.floor(Math.random() * 10000);
  const exportedPath = path.normalize(path.join(os.tmpdir(), 'lanca_mist_export_' + stamp + '.comp'));
  const patchedPath = path.normalize(path.join(os.tmpdir(), 'lanca_mist_patched_' + stamp + '.comp'));

  try {
    const getNames = function () {
      try {
        const list = typeof clip.GetFusionCompNameList === 'function' ? clip.GetFusionCompNameList() : [];
        return Array.isArray(list) ? list.filter(Boolean) : [];
      } catch (_e) {
        return [];
      }
    };
    const getCount = function () {
      try {
        if (typeof clip.GetFusionCompCount === 'function') {
          return Number(clip.GetFusionCompCount()) || 0;
        }
      } catch (_e) {
        // Fallback para lista de nomes
      }
      return getNames().length;
    };

    const initialNames = getNames();
    let count = getCount();
    let createdSeedComp = false;
    let seedCompName = '';

    // Garante que exista ao menos 1 composição no clipe para podermos exportar seu MediaIn1 real
    if (count === 0) {
      if (typeof clip.AddFusionComp === 'function') {
        try {
          clip.AddFusionComp();
        } catch (_addErr) {
          // Segue para tentativa via OpenPage
        }
      }
      await delayMs(200);
      count = getCount();

      if (count === 0 && typeof res.OpenPage === 'function') {
        if (stateFlags) stateFlags.switchedPage = true;
        res.OpenPage('fusion');
        for (let i = 0; i < 6; i++) {
          await delayMs(350);
          count = getCount();
          if (count > 0) break;
        }
      }

      if (count > 0) {
        createdSeedComp = true;
        const afterSeedNames = getNames();
        seedCompName =
          afterSeedNames.find(function (n) {
            return initialNames.indexOf(n) === -1;
          }) || afterSeedNames[0] || '';
      }
    }

    if (count === 0) {
      return { ok: false, reason: 'não foi possível criar composição Fusion inicial no clipe' };
    }

    // Exporta a composição ativa (prefere 'LancaAI_Mist' se já existir para preservar reajustes)
    const currentNames = getNames();
    let exportIdx = count;
    const existingMistIdx = currentNames.indexOf('LancaAI_Mist');
    if (existingMistIdx >= 0) {
      exportIdx = existingMistIdx + 1;
    }

    let compText = '';
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        if (fs.existsSync(exportedPath)) fs.unlinkSync(exportedPath);
      } catch (_rmErr) {
        // Ignora
      }

      const idxTry = attempt === 2 && exportIdx !== 1 ? 1 : exportIdx;
      let exported = false;
      try {
        exported = Boolean(clip.ExportFusionComp(exportedPath, idxTry));
      } catch (_expErr) {
        exported = false;
      }

      if (exported && fs.existsSync(exportedPath)) {
        const txt = fs.readFileSync(exportedPath, 'utf8');
        if (txt && txt.includes('MediaOut1') && txt.includes('Tools')) {
          compText = txt;
          break;
        }
      }

      // Só abre Fusion brevemente se o export direto da página Color não materializou o grafo
      if (attempt === 1 && typeof res.OpenPage === 'function') {
        if (stateFlags) stateFlags.switchedPage = true;
        res.OpenPage('fusion');
      }
      await delayMs(350);
    }

    if (!compText) {
      return {
        ok: false,
        reason: 'ExportFusionComp não gerou um .comp válido com MediaIn1/MediaOut1'
      };
    }

    const patchedText = patchFusionCompWithMist(compText, mistParams);
    fs.writeFileSync(patchedPath, patchedText, 'utf8');

    const countBeforeImport = getCount();
    const namesBeforeImport = getNames();
    let importedComp = null;
    try {
      importedComp = clip.ImportFusionComp(patchedPath);
    } catch (impErr) {
      return {
        ok: false,
        reason: 'ImportFusionComp falhou: ' + (impErr && impErr.message ? impErr.message : String(impErr))
      };
    }

    await delayMs(250);
    const countAfterImport = getCount();
    const namesAfterImport = getNames();
    const newCompName =
      namesAfterImport.find(function (n) {
        return namesBeforeImport.indexOf(n) === -1;
      }) || (namesAfterImport.length > 0 ? namesAfterImport[namesAfterImport.length - 1] : '');

    if (!importedComp && !newCompName && countAfterImport <= countBeforeImport) {
      return { ok: false, reason: 'ImportFusionComp não adicionou a composição ao clipe' };
    }

    // Ativa a nova composição importada com os nós LancaMist_*
    if (newCompName && typeof clip.LoadFusionCompByName === 'function') {
      try {
        clip.LoadFusionCompByName(newCompName);
      } catch (_loadErr) {
        // Segue
      }
    }

    // Remove composição semente vazia criada apenas para exportar o MediaIn1
    if (
      createdSeedComp &&
      seedCompName &&
      seedCompName !== newCompName &&
      typeof clip.DeleteFusionCompByName === 'function'
    ) {
      try {
        clip.DeleteFusionCompByName(seedCompName);
      } catch (_delSeedErr) {
        // Ignora
      }
    }

    // Mantém um nome limpo 'LancaAI_Mist' sem acumular composições duplicadas ao reajustar sliders
    if (newCompName && newCompName !== 'LancaAI_Mist') {
      if (
        namesBeforeImport.indexOf('LancaAI_Mist') !== -1 &&
        typeof clip.DeleteFusionCompByName === 'function'
      ) {
        try {
          clip.DeleteFusionCompByName('LancaAI_Mist');
        } catch (_delOldErr) {
          // Ignora
        }
      }
      if (typeof clip.RenameFusionCompByName === 'function') {
        try {
          const renamed = clip.RenameFusionCompByName(newCompName, 'LancaAI_Mist');
          if (renamed && typeof clip.LoadFusionCompByName === 'function') {
            clip.LoadFusionCompByName('LancaAI_Mist');
          }
        } catch (_renErr) {
          // Mantém o nome importado caso o Resolve não permita renomear
        }
      }
    }

    await delayMs(150);
    return { ok: true, method: 'Export/Import .comp' };
  } catch (err) {
    return {
      ok: false,
      reason: 'Round-trip .comp falhou: ' + (err && err.message ? err.message : String(err))
    };
  } finally {
    try {
      if (fs.existsSync(exportedPath)) fs.unlinkSync(exportedPath);
    } catch (_e1) {
      // Ignora
    }
    try {
      if (fs.existsSync(patchedPath)) fs.unlinkSync(patchedPath);
    } catch (_e2) {
      // Ignora
    }
  }
}

/**
 * Aplica os nós LancaMist_* no Fusion do clipe atual usando cascata definitiva em 3 camadas:
 * 1) Round-trip `.comp` nativo via `clip.ExportFusionComp` + patch de nós + `clip.ImportFusionComp` (Zero-Flicker, 100% WorkflowIntegration)
 * 2) `fuscript.exe` (motor Lua nativo do DaVinci Resolve Studio)
 * 3) Comp vivo direto (`clip.GetFusionCompByIndex` / `res.Fusion().GetCurrentComp` + `comp.Execute`)
 * Só troca e restaura a página se alguma camada realmente precisar abrir o Fusion.
 */
async function injectMistNodesInFusion(res, clip, mistParams, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const allowNonCurrentFallbacks = opts.allowNonCurrentFallbacks !== false;
  const paginaAnterior =
    typeof res.GetCurrentPage === 'function' ? String(res.GetCurrentPage() || 'color') : 'color';
  const paginaRetorno = paginaAnterior || 'color';
  const stateFlags = { switchedPage: false };
  const motivos = [];

  try {
    // Camada 1 (Principal): ExportFusionComp -> patch Lua da árvore Tools -> ImportFusionComp (Zero-Config & Zero-Flicker)
    const r1 = await tryInjectMistViaCompRoundTrip(res, clip, mistParams, stateFlags);
    if (r1.ok) {
      return { mistAplicado: true, mistErro: '', mistMetodo: r1.method };
    }
    if (r1.reason) motivos.push(r1.reason);

    if (allowNonCurrentFallbacks) {
      // Camada 2: fuscript.exe nativo (motor Lua da Blackmagic — atua no clipe sob a agulha)
      stateFlags.switchedPage = true;
      const r2 = await tryInjectMistViaFuscript(mistParams);
      if (r2.ok) {
        return { mistAplicado: true, mistErro: '', mistMetodo: r2.method };
      }
      if (r2.reason) motivos.push(r2.reason);

      // Camada 3: Comp vivo direto (fallback final — atua no clipe sob a agulha)
      stateFlags.switchedPage = true;
      const r3 = await tryInjectMistViaDirectComp(res, clip, mistParams);
      if (r3.ok) {
        return { mistAplicado: true, mistErro: '', mistMetodo: r3.method };
      }
      if (r3.reason) motivos.push(r3.reason);
    }

    return {
      mistAplicado: false,
      mistErro: 'Não foi possível criar os nós Mist no Fusion (' + motivos.join(' | ') + ').'
    };
  } catch (err) {
    return {
      mistAplicado: false,
      mistErro: 'Erro ao injetar Mist no Fusion: ' + (err && err.message ? err.message : String(err))
    };
  } finally {
    try {
      if (stateFlags.switchedPage && typeof res.OpenPage === 'function' && paginaRetorno) {
        res.OpenPage(paginaRetorno);
      }
    } catch (_restoreErr) {
      // Ignora falha ao restaurar página
    }
  }
}

/**
 * Remove o Mist (`LancaMist_*` / composição `LancaAI_Mist`) do Fusion do clipe atual
 * quando o usuário desliga o Mist ou reduz Força e Halation para 0%.
 * - Se o clipe não possui nenhuma composição Fusion ou nenhum nó `LancaMist_`, não faz nada (custo zero).
 * - Se `LancaAI_Mist` contiver apenas nós do Lanca Mist, deleta a composição inteira deixando o clipe limpo.
 * - Se o usuário tiver outros nós customizados na composição, remove apenas `LancaMist_*` e religa `MediaOut1`.
 */
async function removeMistNodesInFusion(res, clip) {
  if (!clip) {
    return { mistRemovido: false, mistErro: '' };
  }

  const getNames = function () {
    try {
      const list = typeof clip.GetFusionCompNameList === 'function' ? clip.GetFusionCompNameList() : [];
      return Array.isArray(list) ? list.filter(Boolean) : [];
    } catch (_e) {
      return [];
    }
  };
  const getCount = function () {
    try {
      if (typeof clip.GetFusionCompCount === 'function') {
        return Number(clip.GetFusionCompCount()) || 0;
      }
    } catch (_e) {
      // Fallback
    }
    return getNames().length;
  };

  const count = getCount();
  if (count === 0) {
    return { mistRemovido: false, mistErro: '' };
  }

  const names = getNames();
  const mistIdx = names.indexOf('LancaAI_Mist');
  const targetIdx = mistIdx >= 0 ? mistIdx + 1 : count;
  const targetName = mistIdx >= 0 ? 'LancaAI_Mist' : (names[targetIdx - 1] || '');

  // Caminho principal via ExportFusionComp (Zero-Flicker)
  if (typeof clip.ExportFusionComp === 'function') {
    const stamp = Date.now() + '_' + Math.floor(Math.random() * 10000);
    const exportedPath = path.normalize(path.join(os.tmpdir(), 'lanca_mist_rm_exp_' + stamp + '.comp'));
    const cleanedPath = path.normalize(path.join(os.tmpdir(), 'lanca_mist_rm_clean_' + stamp + '.comp'));
    try {
      let exported = false;
      try {
        exported = Boolean(clip.ExportFusionComp(exportedPath, targetIdx));
      } catch (_e) {
        exported = false;
      }

      if (exported && fs.existsSync(exportedPath)) {
        const compText = fs.readFileSync(exportedPath, 'utf8');
        const stripped = stripMistFromCompText(compText);
        if (!stripped.hadMist) {
          return { mistRemovido: false, mistErro: '' };
        }

        // Caso 1: composição criada só para o Mist -> deleta a composição limpa!
        if (stripped.onlyMistComp && targetName && typeof clip.DeleteFusionCompByName === 'function') {
          const deleted = Boolean(clip.DeleteFusionCompByName(targetName));
          if (deleted) {
            const remaining = getNames();
            if (remaining.length > 0 && typeof clip.LoadFusionCompByName === 'function') {
              try {
                clip.LoadFusionCompByName(remaining[remaining.length - 1]);
              } catch (_loadErr) {
                // Ignora
              }
            }
            return { mistRemovido: true, mistErro: '' };
          }
        }

        // Caso 2: há nós customizados do usuário -> reimporta a composição sem os nós LancaMist_*
        if (typeof clip.ImportFusionComp === 'function') {
          fs.writeFileSync(cleanedPath, stripped.cleanedCompText, 'utf8');
          const beforeNames = getNames();
          const imported = clip.ImportFusionComp(cleanedPath);
          await delayMs(200);
          const afterNames = getNames();
          const newName =
            afterNames.find(function (n) {
              return beforeNames.indexOf(n) === -1;
            }) || (afterNames.length > 0 ? afterNames[afterNames.length - 1] : '');

          if (imported || newName) {
            if (newName && typeof clip.LoadFusionCompByName === 'function') {
              try {
                clip.LoadFusionCompByName(newName);
              } catch (_lErr) {
                // Ignora
              }
            }
            if (targetName && targetName !== newName && typeof clip.DeleteFusionCompByName === 'function') {
              try {
                clip.DeleteFusionCompByName(targetName);
              } catch (_dErr) {
                // Ignora
              }
            }
            return { mistRemovido: true, mistErro: '' };
          }
        }
      }
    } catch (_rmErr) {
      // Segue para fallback direto
    } finally {
      try {
        if (fs.existsSync(exportedPath)) fs.unlinkSync(exportedPath);
      } catch (_e1) {
        // Ignora
      }
      try {
        if (fs.existsSync(cleanedPath)) fs.unlinkSync(cleanedPath);
      } catch (_e2) {
        // Ignora
      }
    }
  }

  // Fallback rápido: se existe composição nomeada exatamente 'LancaAI_Mist', remove diretamente
  if (mistIdx >= 0 && typeof clip.DeleteFusionCompByName === 'function') {
    try {
      const deleted = Boolean(clip.DeleteFusionCompByName('LancaAI_Mist'));
      if (deleted) {
        const remaining = getNames();
        if (remaining.length > 0 && typeof clip.LoadFusionCompByName === 'function') {
          try {
            clip.LoadFusionCompByName(remaining[remaining.length - 1]);
          } catch (_loadErr) {
            // Ignora
          }
        }
        return { mistRemovido: true, mistErro: '' };
      }
    } catch (_delErr) {
      // Ignora
    }
  }

  return { mistRemovido: false, mistErro: '' };
}

function getClipUniqueKey(clip, trackIdx) {
  if (!clip) return '';
  try {
    if (typeof clip.GetUniqueId === 'function') {
      const uid = String(clip.GetUniqueId() || '').trim();
      if (uid) return 'uid:' + uid;
    }
  } catch (_uidErr) {
    // Fallback por posição + nome
  }
  let start = '';
  let end = '';
  let name = '';
  try {
    if (typeof clip.GetStart === 'function') start = String(clip.GetStart());
  } catch (_sErr) {}
  try {
    if (typeof clip.GetEnd === 'function') end = String(clip.GetEnd());
  } catch (_eErr) {}
  try {
    if (typeof clip.GetName === 'function') name = String(clip.GetName() || '').trim();
  } catch (_nErr) {}
  return 'pos:' + String(trackIdx || 0) + ':' + start + ':' + end + ':' + name;
}

function getClipMediaIdentity(clip) {
  const info = {
    mediaId: '',
    filePath: '',
    mediaName: '',
    clipName: '',
    clipColor: ''
  };
  if (!clip) return info;

  try {
    if (typeof clip.GetName === 'function') {
      info.clipName = String(clip.GetName() || '').trim();
    }
  } catch (_e1) {}

  try {
    if (typeof clip.GetClipColor === 'function') {
      info.clipColor = String(clip.GetClipColor() || '').trim();
    }
  } catch (_e2) {}

  try {
    const mpi = typeof clip.GetMediaPoolItem === 'function' ? clip.GetMediaPoolItem() : null;
    if (mpi) {
      if (typeof mpi.GetMediaId === 'function') {
        info.mediaId = String(mpi.GetMediaId() || '').trim();
      }
      if (typeof mpi.GetName === 'function') {
        info.mediaName = String(mpi.GetName() || '').trim();
      }
      const fp = extractFilePathFromMediaPoolItem(mpi);
      if (fp) {
        info.filePath = path.normalize(fp).toLowerCase();
      }
    }
  } catch (_e3) {}

  return info;
}

function resolveTargetClipsForColor(timeline, currentClip, scopeRaw) {
  const scope = String(scopeRaw || 'current').trim();
  const currentKey = getClipUniqueKey(currentClip, 0);

  if (!scope || scope === 'current') {
    return {
      scope: 'current',
      scopeLabel: 'Clipe atual',
      currentKey: currentKey,
      clips: [{ clip: currentClip, key: currentKey, isCurrent: true }]
    };
  }

  const trackCount = Math.max(1, parseInt(timeline.GetTrackCount && timeline.GetTrackCount('video'), 10) || 1);
  const allEntries = [];
  const seenKeys = new Set();
  let currentTrackIdx = 0;

  const currentStart = typeof currentClip.GetStart === 'function' ? currentClip.GetStart() : null;
  const currentEnd = typeof currentClip.GetEnd === 'function' ? currentClip.GetEnd() : null;
  const currentIdentity = getClipMediaIdentity(currentClip);

  for (let t = 1; t <= trackCount; t++) {
    let items = [];
    try {
      items = (timeline.GetItemListInTrack && timeline.GetItemListInTrack('video', t)) || [];
    } catch (_trackErr) {
      items = [];
    }
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item) continue;
      const key = getClipUniqueKey(item, t);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      let isCurrent = key === currentKey;
      if (!isCurrent && currentStart !== null && currentEnd !== null) {
        try {
          const st = typeof item.GetStart === 'function' ? item.GetStart() : null;
          const en = typeof item.GetEnd === 'function' ? item.GetEnd() : null;
          const nm = typeof item.GetName === 'function' ? String(item.GetName() || '').trim() : '';
          if (st === currentStart && en === currentEnd && nm === currentIdentity.clipName) {
            isCurrent = true;
          }
        } catch (_cmpErr) {}
      }
      if (isCurrent && !currentTrackIdx) {
        currentTrackIdx = t;
      }

      allEntries.push({
        clip: item,
        trackIdx: t,
        key: key,
        isCurrent: isCurrent
      });
    }
  }

  if (scope === 'same_media') {
    const matched = allEntries.filter(function (entry) {
      if (entry.isCurrent) return true;
      const id = getClipMediaIdentity(entry.clip);
      if (currentIdentity.mediaId && id.mediaId && id.mediaId === currentIdentity.mediaId) {
        return true;
      }
      if (currentIdentity.filePath && id.filePath && id.filePath === currentIdentity.filePath) {
        return true;
      }
      if (currentIdentity.mediaName && id.mediaName && id.mediaName === currentIdentity.mediaName) {
        return true;
      }
      return Boolean(currentIdentity.clipName && id.clipName && id.clipName === currentIdentity.clipName);
    });
    return {
      scope: 'same_media',
      scopeLabel: 'Mesma câmera / arquivo',
      currentKey: currentKey,
      clips: matched.length > 0 ? matched : [{ clip: currentClip, key: currentKey, isCurrent: true }]
    };
  }

  if (scope === 'same_color') {
    if (!currentIdentity.clipColor) {
      throw new Error(
        'O clipe atual não tem Cor de Etiqueta (Clip Color) no DaVinci. Clique com o botão direito nos clipes da cena no DaVinci > Clip Color (ex.: Laranja) ou escolha "Mesma câmera / arquivo".'
      );
    }
    const matched = allEntries.filter(function (entry) {
      if (entry.isCurrent) return true;
      const id = getClipMediaIdentity(entry.clip);
      return Boolean(id.clipColor && id.clipColor === currentIdentity.clipColor);
    });
    return {
      scope: 'same_color',
      scopeLabel: 'Etiqueta ' + currentIdentity.clipColor,
      currentKey: currentKey,
      clips: matched.length > 0 ? matched : [{ clip: currentClip, key: currentKey, isCurrent: true }]
    };
  }

  if (scope === 'current_track') {
    const targetTrack = currentTrackIdx || 1;
    const matched = allEntries.filter(function (entry) {
      return entry.trackIdx === targetTrack;
    });
    return {
      scope: 'current_track',
      scopeLabel: 'Faixa V' + targetTrack,
      currentKey: currentKey,
      clips: matched.length > 0 ? matched : [{ clip: currentClip, key: currentKey, isCurrent: true }]
    };
  }

  if (scope === 'all_timeline') {
    return {
      scope: 'all_timeline',
      scopeLabel: 'Toda a timeline',
      currentKey: currentKey,
      clips: allEntries.length > 0 ? allEntries : [{ clip: currentClip, key: currentKey, isCurrent: true }]
    };
  }

  return {
    scope: 'current',
    scopeLabel: 'Clipe atual',
    currentKey: currentKey,
    clips: [{ clip: currentClip, key: currentKey, isCurrent: true }]
  };
}

/**
 * 4) "aplicar-color-davinci"
 * Gestão limpa de LUTs (zero poluição) + suporte a Aplicação em Lote:
 * - Aplicação pontual (padrão): sobrescreve SEMPRE o mesmo arquivo em
 *   `LUT/LancaAI/_Ativos/<Projeto>/<Clipe>_N<no>.cube` (e em `<pastaColor>/`), limpando o cache
 *   do Resolve (`SetLUT(n, '')` -> `RefreshLUTList()` -> `SetLUT(n, path)`) para atualizar na hora
 *   sem acumular dezenas de arquivos a cada refação.
 * - Em modo Lote (`same_media`, `same_color`, `current_track`, `all_timeline`), grava um único `.cube`
 *   e aplica `.drx`, `.cube`, nó de textura e Mist 3-Bandas em todos os clipes correspondentes.
 */
ipcMain.handle('aplicar-color-davinci', async function (_event, payload) {
  try {
    const data = payload && typeof payload === 'object' ? payload : {};
    const cubeContent = String(data.cubeContent || '');
    const nomeSeguro = sanitizeLutName(data.nomeLut);
    const nomeBibliotecaRaw = String(data.nomeBiblioteca || '').trim();
    const salvarNaBiblioteca = Boolean(data.salvarNaBiblioteca);
    const drxPath = String(data.drxPath || '').trim();
    const nodeIndexLut = Math.max(1, parseInt(data.nodeIndexLut, 10) || 1);
    const ativarTextura = Boolean(data.ativarTextura);
    const nodeIndexTextura = parseInt(data.nodeIndexTextura, 10) || 0;
    const pastaColorRaw = String(data.pastaColor || '').trim();
    const apenasExportar = Boolean(data.apenasExportar);
    const applyScope = String(data.applyScope || 'current').trim();
    const mistParams = data.mistParams && typeof data.mistParams === 'object' ? data.mistParams : null;

    if (!cubeContent.trim()) {
      throw new Error('O conteúdo do arquivo .cube está vazio. Gere o Look antes de salvar ou aplicar.');
    }

    const resolveLutRoot = getResolveLutRootDirectory();
    const projectLutDir = pastaColorRaw
      ? pastaColorRaw
      : path.join(getDataDirectory(), 'LUTs');

    if (!fs.existsSync(projectLutDir)) {
      fs.mkdirSync(projectLutDir, { recursive: true });
    }

    // Caso 1: Exportação explícita de Look para Biblioteca (`💾 Salvar .cube`)
    if (apenasExportar) {
      const libName = sanitizeLutName(nomeBibliotecaRaw || nomeSeguro);
      const libFileName = libName + '.cube';
      const projectLutPath = path.join(projectLutDir, libFileName);
      fs.writeFileSync(projectLutPath, cubeContent, 'utf8');

      const libraryDir = path.join(resolveLutRoot, 'Biblioteca');
      const resolveLutPath = path.join(libraryDir, libFileName);
      const relativeLutPath = 'LancaAI/Biblioteca/' + libFileName;

      let savedInResolveLutDir = false;
      let resolveLutDirWarning = '';
      try {
        if (!fs.existsSync(libraryDir)) {
          fs.mkdirSync(libraryDir, { recursive: true });
        }
        fs.writeFileSync(resolveLutPath, cubeContent, 'utf8');
        savedInResolveLutDir = true;
      } catch (writeErr) {
        resolveLutDirWarning =
          'Aviso: não foi possível gravar na pasta ProgramData do Resolve (' +
          (writeErr && writeErr.message ? writeErr.message : String(writeErr)) +
          '). Usando a cópia do projeto.';
      }

      return {
        ok: true,
        lutPath: savedInResolveLutDir ? resolveLutPath : projectLutPath,
        projectLutPath: projectLutPath,
        resolveLutPath: savedInResolveLutDir ? resolveLutPath : '',
        relativeLutPath: relativeLutPath,
        savedInLibrary: savedInResolveLutDir,
        mistAplicado: false,
        mistRemovido: false,
        mistErro: '',
        warning: resolveLutDirWarning,
        mensagem:
          'Look "' +
          libFileName +
          '" salvo na Biblioteca!' +
          (savedInResolveLutDir
            ? ' Disponível em LUT/LancaAI/Biblioteca/ e na pasta do projeto.'
            : ' Salvo na pasta do projeto. ' + resolveLutDirWarning)
      };
    }

    // Caso 2: Aplicação direta no DaVinci Resolve (Clipe atual ou Lote)
    const { res, project, timeline } = getActiveSession();

    const clip = timeline.GetCurrentVideoItem && timeline.GetCurrentVideoItem();
    if (!clip) {
      throw new Error(
        'Nenhum clipe de vídeo encontrado sob a agulha na timeline. Posicione a agulha sobre um clipe antes de aplicar o Color.'
      );
    }

    if (drxPath && !fs.existsSync(drxPath)) {
      throw new Error('Arquivo PowerGrade (.drx) não encontrado no disco: ' + drxPath);
    }

    const batchInfo = resolveTargetClipsForColor(timeline, clip, applyScope);
    const targetEntries = batchInfo.clips;
    const isBatch = targetEntries.length > 1 || batchInfo.scope !== 'current';

    const projectNameRaw = (typeof project.GetName === 'function' && project.GetName()) || 'Projeto';
    const clipName = (typeof clip.GetName === 'function' && clip.GetName()) || 'clipe_atual';
    const projectSeg = sanitizePathSegment(projectNameRaw, 'Projeto', 36);
    const clipSeg = sanitizePathSegment(clipName, 'Clipe', 44);

    // Aplicação pontual determinística: sobrescreve SEMPRE o mesmo arquivo (zero acúmulo mesmo em lote!)
    const activeFileName = clipSeg + '_N' + nodeIndexLut + '.cube';
    const projectLutPath = path.join(projectLutDir, activeFileName);
    fs.writeFileSync(projectLutPath, cubeContent, 'utf8');

    const activeResolveDir = path.join(resolveLutRoot, '_Ativos', projectSeg);
    let resolveLutPath = path.join(activeResolveDir, activeFileName);
    let relativeLutPath = 'LancaAI/_Ativos/' + projectSeg + '/' + activeFileName;
    let displayLutName = activeFileName;

    let savedInResolveLutDir = false;
    let savedInLibraryPath = '';
    let resolveLutDirWarning = '';

    try {
      if (!fs.existsSync(activeResolveDir)) {
        fs.mkdirSync(activeResolveDir, { recursive: true });
      }
      fs.writeFileSync(resolveLutPath, cubeContent, 'utf8');
      savedInResolveLutDir = true;

      if (salvarNaBiblioteca) {
        const libName = sanitizeLutName(nomeBibliotecaRaw || nomeSeguro);
        const libFileName = libName + '.cube';
        const libraryDir = path.join(resolveLutRoot, 'Biblioteca');
        if (!fs.existsSync(libraryDir)) {
          fs.mkdirSync(libraryDir, { recursive: true });
        }
        savedInLibraryPath = path.join(libraryDir, libFileName);
        fs.writeFileSync(savedInLibraryPath, cubeContent, 'utf8');
        resolveLutPath = savedInLibraryPath;
        relativeLutPath = 'LancaAI/Biblioteca/' + libFileName;
        displayLutName = libFileName;
      }
    } catch (writeErr) {
      resolveLutDirWarning =
        'Aviso: não foi possível gravar na pasta ProgramData do Resolve (' +
        (writeErr && writeErr.message ? writeErr.message : String(writeErr)) +
        '). Usando a cópia do projeto.';
    }

    const primaryLutPath = savedInResolveLutDir ? resolveLutPath : projectLutPath;

    // Fase 1: prepara NodeGraph, aplica .drx (se houver) e desanexa LUT antiga para bust de cache
    const preparedClips = [];
    let skippedNoGraph = 0;
    let drxAppliedCount = 0;

    for (let i = 0; i < targetEntries.length; i++) {
      const entry = targetEntries[i];
      const targetClip = entry.clip;
      let graph = targetClip && targetClip.GetNodeGraph ? targetClip.GetNodeGraph() : null;
      if (!graph || typeof graph.SetLUT !== 'function') {
        if (!isBatch) {
          throw new Error(
            'Não foi possível acessar o NodeGraph do clipe "' +
              clipName +
              '". Verifique se o clipe aceita correção de cor na página Color.'
          );
        }
        skippedNoGraph++;
        continue;
      }

      let drxAppliedClip = false;
      if (drxPath) {
        if (typeof graph.ApplyGradeFromDRX === 'function') {
          try {
            drxAppliedClip = Boolean(graph.ApplyGradeFromDRX(drxPath, 0));
          } catch (_gDrxErr) {
            drxAppliedClip = false;
          }
        }
        if (!drxAppliedClip && typeof timeline.ApplyGradeFromDRX === 'function') {
          try {
            drxAppliedClip = Boolean(timeline.ApplyGradeFromDRX(drxPath, 0, [targetClip]));
          } catch (_tDrxErr) {
            drxAppliedClip = false;
          }
        }
        if (!drxAppliedClip && !isBatch) {
          throw new Error(
            'O DaVinci Resolve não conseguiu aplicar o PowerGrade (.drx): ' + path.basename(drxPath)
          );
        }
        if (drxAppliedClip) {
          drxAppliedCount++;
          if (typeof targetClip.GetNodeGraph === 'function') {
            const refreshedGraph = targetClip.GetNodeGraph();
            if (refreshedGraph) graph = refreshedGraph;
          }
        }
      }

      try {
        graph.SetLUT(nodeIndexLut, '');
      } catch (_clearLutErr) {
        // Ignora caso o nó estivesse vazio
      }

      preparedClips.push({
        clip: targetClip,
        graph: graph,
        isCurrent: Boolean(entry.isCurrent),
        drxApplied: drxAppliedClip
      });
    }

    if (preparedClips.length === 0) {
      throw new Error('Nenhum clipe de vídeo compatível encontrado no escopo selecionado.');
    }

    // Atualiza o catálogo de LUTs do Resolve uma única vez para todo o lote
    if (typeof project.RefreshLUTList === 'function') {
      project.RefreshLUTList();
    }

    // Fase 2: aplica a LUT .cube, nó de textura e sincroniza Mist 3-Bandas em cada clipe
    const mistStrength = mistParams ? clampNum(mistParams.strength, 0, 1) : 0;
    const mistHalation = mistParams ? clampNum(mistParams.halation, 0, 1) : 0;
    const shouldApplyMist = Boolean(mistParams && mistParams.enabled && (mistStrength > 0 || mistHalation > 0));

    let lutAppliedCount = 0;
    let lutFailedCount = 0;
    let texturaAtualizadaCount = 0;
    let mistAppliedCount = 0;
    let mistRemovedCount = 0;
    let mistFailedCount = 0;
    let firstMistError = '';
    let lastMistMethod = '';

    for (let i = 0; i < preparedClips.length; i++) {
      const item = preparedClips[i];
      const graph = item.graph;
      const targetClip = item.clip;

      let lutApplied = false;
      if (savedInResolveLutDir) {
        lutApplied = Boolean(graph.SetLUT(nodeIndexLut, relativeLutPath));
        if (!lutApplied) {
          lutApplied = Boolean(graph.SetLUT(nodeIndexLut, resolveLutPath));
        }
      }
      if (!lutApplied) {
        lutApplied = Boolean(graph.SetLUT(nodeIndexLut, projectLutPath));
      }

      if (!lutApplied) {
        if (!isBatch) {
          const nodeCount =
            typeof graph.GetNumNodes === 'function' ? Number(graph.GetNumNodes()) || 0 : 0;
          throw new Error(
            'Não foi possível aplicar a LUT "' +
              displayLutName +
              '" no nó ' +
              nodeIndexLut +
              (nodeCount > 0 && nodeIndexLut > nodeCount
                ? ' (o clipe atual possui apenas ' + nodeCount + ' nó(s)).'
                : '. Verifique se o nó ' +
                  nodeIndexLut +
                  ' existe na árvore de nós e se a pasta de LUTs do Resolve tem permissão de escrita.')
          );
        }
        lutFailedCount++;
        continue;
      }

      lutAppliedCount++;

      if (item.drxApplied && nodeIndexTextura > 0 && typeof graph.SetNodeEnabled === 'function') {
        try {
          if (graph.SetNodeEnabled(nodeIndexTextura, ativarTextura)) {
            texturaAtualizadaCount++;
          }
        } catch (_texErr) {
          // Ignora falha pontual de textura
        }
      }

      if (shouldApplyMist) {
        const mistRes = await injectMistNodesInFusion(
          res,
          targetClip,
          {
            strength: mistStrength,
            warmth: clampNum(mistParams.warmth, -1, 1),
            halation: mistHalation
          },
          { allowNonCurrentFallbacks: item.isCurrent }
        );
        if (mistRes && mistRes.mistAplicado) {
          mistAppliedCount++;
          if (mistRes.mistMetodo) lastMistMethod = String(mistRes.mistMetodo);
        } else {
          mistFailedCount++;
          if (!firstMistError && mistRes && mistRes.mistErro) {
            firstMistError = String(mistRes.mistErro);
          }
        }
      } else {
        const rmRes = await removeMistNodesInFusion(res, targetClip);
        if (rmRes && rmRes.mistRemovido) {
          mistRemovedCount++;
        } else if (rmRes && rmRes.mistErro && !firstMistError) {
          firstMistError = String(rmRes.mistErro);
        }
      }
    }

    if (lutAppliedCount === 0) {
      throw new Error(
        'Não foi possível aplicar a LUT no nó ' +
          nodeIndexLut +
          ' em nenhum dos clipes selecionados. Verifique se os clipes possuem o nó ' +
          nodeIndexLut +
          '.'
      );
    }

    const msgParts = [];
    if (!isBatch || targetEntries.length === 1) {
      msgParts.push(
        (salvarNaBiblioteca
          ? 'Look "' + displayLutName + '" salvo na Biblioteca e aplicado'
          : 'Cor atualizada em "' + clipName + '" (sobrescrito sem acumular LUTs)') +
          ' no nó ' +
          nodeIndexLut
      );
      if (drxAppliedCount > 0) {
        msgParts.push('DRX "' + path.basename(drxPath) + '" carregado');
        if (nodeIndexTextura > 0) {
          msgParts.push('Nó de textura ' + nodeIndexTextura + (ativarTextura ? ' ativado' : ' desativado'));
        }
      }
      if (mistAppliedCount > 0) {
        msgParts.push(
          'Mist 3-Bandas Linear aplicado no Fusion' + (lastMistMethod ? ' (' + lastMistMethod + ')' : '')
        );
      } else if (mistRemovedCount > 0) {
        msgParts.push('Mist removido do Fusion');
      } else if (firstMistError) {
        msgParts.push('Erro no Mist: ' + firstMistError);
      }
    } else {
      msgParts.push(
        'Lote (' +
          batchInfo.scopeLabel +
          '): Look aplicado em ' +
          lutAppliedCount +
          ' clipe(s) no nó ' +
          nodeIndexLut
      );
      if (salvarNaBiblioteca) {
        msgParts.push('salvo na Biblioteca como "' + displayLutName + '"');
      }
      if (drxAppliedCount > 0) {
        msgParts.push('DRX aplicado em ' + drxAppliedCount);
      }
      if (mistAppliedCount > 0) {
        msgParts.push('Mist aplicado em ' + mistAppliedCount);
      } else if (mistRemovedCount > 0) {
        msgParts.push('Mist removido de ' + mistRemovedCount);
      }
      if (skippedNoGraph > 0) {
        msgParts.push(skippedNoGraph + ' gerador(es)/título(s) ignorado(s)');
      }
      if (lutFailedCount > 0) {
        msgParts.push(lutFailedCount + ' sem o nó ' + nodeIndexLut);
      }
      if (mistFailedCount > 0) {
        msgParts.push('Mist não pôde ser aplicado em ' + mistFailedCount + ' clipe(s)');
      }
    }

    const combinedWarning = [resolveLutDirWarning, firstMistError].filter(Boolean).join(' ');

    return {
      ok: true,
      lutPath: primaryLutPath,
      projectLutPath: projectLutPath,
      resolveLutPath: savedInResolveLutDir ? resolveLutPath : '',
      relativeLutPath: relativeLutPath,
      savedInLibrary: Boolean(savedInLibraryPath),
      libraryLutPath: savedInLibraryPath,
      applyScope: batchInfo.scope,
      appliedCount: lutAppliedCount,
      totalTargetCount: targetEntries.length,
      drxApplied: drxAppliedCount > 0,
      texturaAtualizada: texturaAtualizadaCount > 0,
      mistAplicado: mistAppliedCount > 0,
      mistApplied: mistAppliedCount > 0,
      mistRemovido: mistRemovedCount > 0,
      mistErro: firstMistError,
      clipName: clipName,
      warning: combinedWarning,
      mensagem: msgParts.join(' · ') + '!'
    };
  } catch (err) {
    return {
      ok: false,
      mistAplicado: false,
      mistRemovido: false,
      mistErro: err && err.message ? err.message : String(err),
      error: err && err.message ? err.message : String(err)
    };
  }
});

/**
 * 5) "limpar-color-davinci"
 * Limpeza cirúrgica em 1 clique do grade aplicado pelo Lança AI no clipe atual:
 * - Remove a LUT do nó escolhido (`nodeIndexLut`) + qualquer outra LUT da pasta `LancaAI/` no clipe.
 * - Remove a composição/nós de Pro-Mist (`LancaAI_Mist` / `LancaMist_*`) no Fusion, sem apagar outros nós do usuário.
 */
ipcMain.handle('limpar-color-davinci', async function (_event, payload) {
  try {
    const data = payload && typeof payload === 'object' ? payload : {};
    const nodeIndexLut = Math.max(1, parseInt(data.nodeIndexLut, 10) || 1);
    const { res, timeline } = getActiveSession();

    const clip = timeline.GetCurrentVideoItem && timeline.GetCurrentVideoItem();
    if (!clip) {
      throw new Error('Nenhum clipe de vídeo encontrado sob a agulha na timeline para limpar.');
    }

    const clipName = (typeof clip.GetName === 'function' && clip.GetName()) || 'clipe_atual';
    const graph = clip.GetNodeGraph && clip.GetNodeGraph();
    if (!graph || typeof graph.SetLUT !== 'function') {
      throw new Error('Não foi possível acessar os nós de cor do clipe "' + clipName + '".');
    }

    const clearedNodes = [];
    const nodeCount = typeof graph.GetNumNodes === 'function' ? Number(graph.GetNumNodes()) || 1 : 1;

    // 1) Verifica e limpa o nó selecionado para o LUT
    if (nodeIndexLut <= nodeCount) {
      let hadLut = true;
      if (typeof graph.GetLUT === 'function') {
        try {
          hadLut = Boolean(String(graph.GetLUT(nodeIndexLut) || '').trim());
        } catch (_gErr) {
          hadLut = true;
        }
      }
      if (hadLut) {
        try {
          if (graph.SetLUT(nodeIndexLut, '')) {
            clearedNodes.push(nodeIndexLut);
          }
        } catch (_cErr) {
          // Ignora erro pontual
        }
      }
    }

    // 2) Varre outros nós buscando LUTs geradas pelo LancaAI para limpeza completa sem tocar em CSTs do usuário
    if (typeof graph.GetLUT === 'function') {
      for (let n = 1; n <= nodeCount; n++) {
        if (n === nodeIndexLut) continue;
        try {
          const existingLut = String(graph.GetLUT(n) || '');
          if (existingLut && /LancaAI/i.test(existingLut)) {
            if (graph.SetLUT(n, '')) {
              clearedNodes.push(n);
            }
          }
        } catch (_scanErr) {
          // Ignora
        }
      }
    }

    // 3) Remove o Mist 3-Bandas do Fusion se presente
    const rmRes = await removeMistNodesInFusion(res, clip);
    const mistRemovido = Boolean(rmRes && rmRes.mistRemovido);
    const mistErro = rmRes && rmRes.mistErro ? String(rmRes.mistErro) : '';

    const parts = [];
    if (clearedNodes.length > 0) {
      parts.push('LUT removida do(s) nó(s) ' + clearedNodes.join(', '));
    }
    if (mistRemovido) {
      parts.push('Pro-Mist removido do Fusion');
    }
    if (mistErro) {
      parts.push('Aviso Mist: ' + mistErro);
    }

    const mensagem =
      parts.length > 0
        ? 'Grade limpo em "' + clipName + '" (' + parts.join(' · ') + ').'
        : 'O clipe "' + clipName + '" já estava limpo (sem LUT no nó ' + nodeIndexLut + ' e sem Pro-Mist).';

    return {
      ok: true,
      clipName: clipName,
      clearedNodes: clearedNodes,
      mistRemovido: mistRemovido,
      mistErro: mistErro,
      mensagem: mensagem
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

/* ============================================================================
 * FAXINA DE CACHE DO DAVINCI RESOLVE (CacheClip)
 * ============================================================================ */

function normalizeFsPathForCompare(p) {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSafeCacheBaseDir(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return false;
  const resolved = path.resolve(dirPath.trim());
  const parsed = path.parse(resolved);
  // Nunca permitir raiz do disco (C:\, D:\, /)
  if (!resolved || resolved === parsed.root) return false;
  // Nunca permitir pasta home inteira do usuário ou diretórios críticos do sistema
  const cmp = normalizeFsPathForCompare(resolved);
  const blocked = [
    os.homedir(),
    path.join(os.homedir(), 'Documents'),
    path.join(os.homedir(), 'Documentos'),
    path.join(os.homedir(), 'Desktop'),
    path.join(os.homedir(), 'Downloads'),
    path.join(os.homedir(), 'Videos'),
    'C:\\Windows',
    'C:\\Program Files',
    'C:\\Program Files (x86)',
    'C:\\Users'
  ].map(normalizeFsPathForCompare);
  if (blocked.indexOf(cmp) !== -1) return false;
  return true;
}

function formatBytesLabel(bytes) {
  const num = Number(bytes) || 0;
  if (num >= 1024 * 1024 * 1024) {
    return (num / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }
  if (num >= 1024 * 1024) {
    return (num / (1024 * 1024)).toFixed(1) + ' MB';
  }
  if (num >= 1024) {
    return (num / 1024).toFixed(0) + ' KB';
  }
  return num + ' B';
}

function formatDatePtBr(mtimeMs) {
  if (!mtimeMs || !Number.isFinite(mtimeMs)) return '--';
  const d = new Date(mtimeMs);
  const pad = function (n) { return String(n).padStart(2, '0'); };
  return (
    pad(d.getDate()) + '/' + pad(d.getMonth() + 1) + '/' + d.getFullYear() +
    ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
  );
}

async function isExistingDirectory(p) {
  if (!p || typeof p !== 'string') return false;
  try {
    const st = await fs.promises.stat(p);
    return st.isDirectory();
  } catch (_err) {
    return false;
  }
}

async function resolveCandidateCacheDir(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  const cleaned = rawPath.trim();
  if (!cleaned) return '';
  const resolved = path.resolve(cleaned);
  // Se o caminho já termina com CacheClip e existe, usa direto
  if (path.basename(resolved).toLowerCase() === 'cacheclip') {
    if (await isExistingDirectory(resolved)) return resolved;
  }
  // Se o DaVinci devolveu a pasta raiz de mídia que contém "CacheClip", prefere a subpasta CacheClip
  const nested = path.join(resolved, 'CacheClip');
  if (await isExistingDirectory(nested)) return nested;
  if (await isExistingDirectory(resolved)) return resolved;
  return '';
}

async function discoverDaVinciCacheClipPath(config) {
  let activeProjectName = '';
  let resolveSettingPath = '';

  try {
    if (resolve) {
      const pm = resolve.GetProjectManager && resolve.GetProjectManager();
      const project = pm && pm.GetCurrentProject && pm.GetCurrentProject();
      if (project) {
        if (typeof project.GetName === 'function') {
          activeProjectName = String(project.GetName() || '').trim();
        }
        if (typeof project.GetSetting === 'function') {
          resolveSettingPath =
            String(project.GetSetting('cacheClipPath') || '').trim() ||
            String(project.GetSetting('cacheClipFolder') || '').trim();
        }
      }
    }
  } catch (_err) {
    // Segue sem depender do Resolve aberto
  }

  // 1) Caminho salvo manualmente pelo usuário em config.json
  if (config && config.cacheClipPath) {
    const manualDir = await resolveCandidateCacheDir(config.cacheClipPath);
    if (manualDir && isSafeCacheBaseDir(manualDir)) {
      return { found: true, cacheDir: manualDir, source: 'config', activeProjectName: activeProjectName };
    }
  }

  // 2) Caminho retornado pelo projeto atual do DaVinci Resolve
  if (resolveSettingPath) {
    const resolveDir = await resolveCandidateCacheDir(resolveSettingPath);
    if (resolveDir && isSafeCacheBaseDir(resolveDir)) {
      return { found: true, cacheDir: resolveDir, source: 'resolve', activeProjectName: activeProjectName };
    }
  }

  // 3) Caminhos padrão comuns no Windows (e fallbacks)
  const home = os.homedir();
  const commonCandidates = [
    path.join(home, 'Videos', 'CacheClip'),
    path.join(home, 'Movies', 'CacheClip'),
    'D:\\CacheClip',
    'C:\\CacheClip',
    'E:\\CacheClip',
    'F:\\CacheClip',
    'D:\\DaVinci Resolve\\CacheClip',
    'C:\\Users\\Public\\Videos\\CacheClip',
    path.join(home, 'CacheClip')
  ];

  for (let i = 0; i < commonCandidates.length; i++) {
    const candidate = commonCandidates[i];
    if (isSafeCacheBaseDir(candidate) && (await isExistingDirectory(candidate))) {
      return {
        found: true,
        cacheDir: path.resolve(candidate),
        source: 'auto',
        activeProjectName: activeProjectName
      };
    }
  }

  return {
    found: false,
    cacheDir: (config && config.cacheClipPath) ? config.cacheClipPath : '',
    source: 'none',
    activeProjectName: activeProjectName
  };
}

async function computeDirectoryStatsAsync(rootDir) {
  let totalBytes = 0;
  let fileCount = 0;
  let latestMtimeMs = 0;

  try {
    const rootStat = await fs.promises.lstat(rootDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return { bytes: 0, fileCount: 0, latestMtimeMs: 0 };
    }
    latestMtimeMs = rootStat.mtimeMs || 0;
  } catch (_err) {
    return { bytes: 0, fileCount: 0, latestMtimeMs: 0 };
  }

  const stack = [rootDir];
  while (stack.length > 0) {
    const currentDir = stack.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    } catch (_err) {
      continue;
    }

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry || !entry.name || entry.isSymbolicLink()) continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        try {
          const st = await fs.promises.lstat(fullPath);
          if (!st.isSymbolicLink()) {
            totalBytes += st.size || 0;
            fileCount += 1;
            if ((st.mtimeMs || 0) > latestMtimeMs) {
              latestMtimeMs = st.mtimeMs;
            }
          }
        } catch (_err) {
          // Ignora arquivos bloqueados/removidos durante a varredura
        }
      }
    }
  }

  return { bytes: totalBytes, fileCount: fileCount, latestMtimeMs: latestMtimeMs };
}

async function scanDaVinciCacheAsync(config) {
  const alertLimitGb =
    config && Number.isFinite(Number(config.cacheAlertLimitGb)) && Number(config.cacheAlertLimitGb) >= 1
      ? Number(config.cacheAlertLimitGb)
      : 30;

  const discovery = await discoverDaVinciCacheClipPath(config);
  if (!discovery.found || !discovery.cacheDir) {
    return {
      ok: true,
      found: false,
      cacheDir: discovery.cacheDir || '',
      source: discovery.source,
      activeProjectName: discovery.activeProjectName || '',
      totalBytes: 0,
      totalGb: 0,
      totalLabel: '0.00 GB',
      looseFilesBytes: 0,
      alertLimitGb: alertLimitGb,
      exceedsLimit: false,
      protectedPath: '',
      folders: []
    };
  }

  const cacheDir = discovery.cacheDir;
  let entries = [];
  try {
    entries = await fs.promises.readdir(cacheDir, { withFileTypes: true });
  } catch (err) {
    throw new Error('Não foi possível ler a pasta CacheClip (' + cacheDir + '): ' + (err.message || String(err)));
  }

  const subdirs = [];
  let looseFilesBytes = 0;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || !entry.name || entry.isSymbolicLink()) continue;
    const fullPath = path.join(cacheDir, entry.name);
    if (entry.isDirectory()) {
      subdirs.push({ name: entry.name, fullPath: fullPath });
    } else if (entry.isFile()) {
      try {
        const st = await fs.promises.lstat(fullPath);
        if (!st.isSymbolicLink()) looseFilesBytes += st.size || 0;
      } catch (_err) {
        // Ignora arquivo temporário inacessível
      }
    }
  }

  // Varre subpastas em lotes concorrentes de 4 para manter UI fluida
  const folders = [];
  const batchSize = 4;
  for (let i = 0; i < subdirs.length; i += batchSize) {
    const slice = subdirs.slice(i, i + batchSize);
    const batchResults = await Promise.all(
      slice.map(async function (item) {
        const stats = await computeDirectoryStatsAsync(item.fullPath);
        return {
          name: item.name,
          path: item.fullPath,
          bytes: stats.bytes,
          sizeLabel: formatBytesLabel(stats.bytes),
          fileCount: stats.fileCount,
          mtimeMs: stats.latestMtimeMs,
          mtimeLabel: formatDatePtBr(stats.latestMtimeMs),
          isProtected: false
        };
      })
    );
    for (let j = 0; j < batchResults.length; j++) {
      folders.push(batchResults[j]);
    }
  }

  // Identifica a subpasta mais recentemente modificada como protegida por padrão
  let mostRecentIdx = -1;
  let maxMtime = -1;
  for (let i = 0; i < folders.length; i++) {
    if (folders[i].mtimeMs > maxMtime) {
      maxMtime = folders[i].mtimeMs;
      mostRecentIdx = i;
    }
  }
  let protectedPath = '';
  if (mostRecentIdx >= 0) {
    folders[mostRecentIdx].isProtected = true;
    protectedPath = folders[mostRecentIdx].path;
  }

  // Ordena da maior para a menor (e desempata por data mais antiga primeiro)
  folders.sort(function (a, b) {
    if (b.bytes !== a.bytes) return b.bytes - a.bytes;
    return a.mtimeMs - b.mtimeMs;
  });

  let totalBytes = looseFilesBytes;
  for (let i = 0; i < folders.length; i++) {
    totalBytes += folders[i].bytes;
  }

  const totalGb = Math.round((totalBytes / (1024 * 1024 * 1024)) * 100) / 100;

  return {
    ok: true,
    found: true,
    cacheDir: cacheDir,
    source: discovery.source,
    activeProjectName: discovery.activeProjectName || '',
    totalBytes: totalBytes,
    totalGb: totalGb,
    totalLabel: totalGb.toFixed(2) + ' GB',
    looseFilesBytes: looseFilesBytes,
    alertLimitGb: alertLimitGb,
    exceedsLimit: totalGb >= alertLimitGb,
    protectedPath: protectedPath,
    folders: folders
  };
}

async function isDirectSafeSubfolderOfCache(baseDir, candidatePath) {
  if (!baseDir || !candidatePath || typeof candidatePath !== 'string') return false;
  if (!isSafeCacheBaseDir(baseDir)) return false;

  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(candidatePath);
  const cmpBase = normalizeFsPathForCompare(resolvedBase);
  const cmpTarget = normalizeFsPathForCompare(resolvedTarget);
  const cmpParent = normalizeFsPathForCompare(path.dirname(resolvedTarget));

  if (cmpTarget === cmpBase) return false;
  if (!cmpTarget.startsWith(cmpBase + path.sep)) return false;
  // Apenas subpastas diretas dentro de CacheClip podem ser removidas
  if (cmpParent !== cmpBase) return false;

  try {
    const st = await fs.promises.lstat(resolvedTarget);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    return true;
  } catch (_err) {
    return false;
  }
}

ipcMain.handle('verificar-cache-davinci', async function (_event, payload) {
  try {
    let config = readConfigJson().config;
    if (payload && payload.saveLimit && payload.alertLimitGb !== undefined) {
      const nextLimit = Number(payload.alertLimitGb);
      if (Number.isFinite(nextLimit) && nextLimit >= 1 && nextLimit <= 5000) {
        config = writeConfigPatch({ cacheAlertLimitGb: nextLimit });
      }
    }
    return await scanDaVinciCacheAsync(config);
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

ipcMain.handle('selecionar-pasta-cache', async function () {
  try {
    const current = readConfigJson().config;
    const defaultPath =
      current.cacheClipPath && fs.existsSync(current.cacheClipPath)
        ? current.cacheClipPath
        : path.join(os.homedir(), 'Videos');

    const result = await dialog.showOpenDialog(mainWindow || null, {
      title: 'Selecionar pasta CacheClip do DaVinci Resolve',
      defaultPath: defaultPath,
      properties: ['openDirectory']
    });

    if (!result || result.canceled || !Array.isArray(result.filePaths) || !result.filePaths[0]) {
      return { ok: true, canceled: true };
    }

    const chosenRaw = path.resolve(result.filePaths[0]);
    const chosenResolved = (await resolveCandidateCacheDir(chosenRaw)) || chosenRaw;

    if (!isSafeCacheBaseDir(chosenResolved)) {
      return {
        ok: false,
        error: 'Selecione especificamente a pasta CacheClip (não a raiz do disco ou pasta de sistema/usuário).'
      };
    }

    const updatedConfig = writeConfigPatch({ cacheClipPath: chosenResolved });
    const scan = await scanDaVinciCacheAsync(updatedConfig);

    return {
      ok: true,
      canceled: false,
      cacheDir: chosenResolved,
      scan: scan
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

ipcMain.handle('limpar-cache-davinci', async function (_event, payload) {
  try {
    const config = readConfigJson().config;
    const preScan = await scanDaVinciCacheAsync(config);

    if (!preScan.found || !preScan.cacheDir) {
      throw new Error('Pasta CacheClip não localizada. Use "Alterar Pasta" para apontar onde fica seu CacheClip.');
    }

    const baseDir = preScan.cacheDir;
    if (!isSafeCacheBaseDir(baseDir)) {
      throw new Error('Pasta configurada como CacheClip não passou na verificação de segurança.');
    }

    const limparTudoExcetoAtual = Boolean(payload && payload.limparTudoExcetoAtual);
    const protectedCmp = preScan.protectedPath ? normalizeFsPathForCompare(preScan.protectedPath) : '';

    // Mapa de tamanho pré-calculado por caminho normalizado
    const sizeByCmp = {};
    for (let i = 0; i < preScan.folders.length; i++) {
      const f = preScan.folders[i];
      sizeByCmp[normalizeFsPathForCompare(f.path)] = f.bytes;
    }

    let targets = [];
    if (limparTudoExcetoAtual) {
      targets = preScan.folders
        .filter(function (f) {
          return !f.isProtected && normalizeFsPathForCompare(f.path) !== protectedCmp;
        })
        .map(function (f) {
          return f.path;
        });
    } else if (payload && Array.isArray(payload.folderPaths)) {
      const seen = {};
      for (let i = 0; i < payload.folderPaths.length; i++) {
        const rawTarget = String(payload.folderPaths[i] || '').trim();
        if (!rawTarget) continue;
        const cmp = normalizeFsPathForCompare(rawTarget);
        if (seen[cmp]) continue;
        seen[cmp] = true;
        targets.push(path.resolve(rawTarget));
      }
    }

    if (targets.length === 0) {
      return {
        ok: true,
        freedBytes: 0,
        freedGb: 0,
        freedLabel: '0.00 GB',
        deletedCount: 0,
        failedItems: [],
        message: limparTudoExcetoAtual
          ? 'Nenhuma pasta antiga para remover (apenas a pasta mais recente está presente).'
          : 'Nenhuma subpasta selecionada para remoção.',
        scan: preScan
      };
    }

    let freedBytes = 0;
    let deletedCount = 0;
    const failedItems = [];

    for (let i = 0; i < targets.length; i++) {
      const targetPath = targets[i];
      const safe = await isDirectSafeSubfolderOfCache(baseDir, targetPath);
      if (!safe) {
        failedItems.push({
          name: path.basename(targetPath),
          error: 'Caminho rejeitado pela proteção de diretório CacheClip.'
        });
        continue;
      }

      const expectedBytes = sizeByCmp[normalizeFsPathForCompare(targetPath)] || 0;
      try {
        await fs.promises.rm(targetPath, {
          recursive: true,
          force: true,
          maxRetries: 2,
          retryDelay: 120
        });
        deletedCount += 1;
        freedBytes += expectedBytes;
      } catch (rmErr) {
        failedItems.push({
          name: path.basename(targetPath),
          error: rmErr && rmErr.message ? rmErr.message : 'Arquivo em uso pelo DaVinci Resolve'
        });
      }
    }

    const refreshedScan = await scanDaVinciCacheAsync(config);
    const actualFreedBytes = Math.max(0, preScan.totalBytes - refreshedScan.totalBytes, freedBytes);
    const freedGb = Math.round((actualFreedBytes / (1024 * 1024 * 1024)) * 100) / 100;

    return {
      ok: true,
      freedBytes: actualFreedBytes,
      freedGb: freedGb,
      freedLabel: formatBytesLabel(actualFreedBytes),
      deletedCount: deletedCount,
      failedItems: failedItems,
      scan: refreshedScan
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

/* ============================================================================
 * CORTES IA — GARIMPEIRO DE CORTES EM 4 ETAPAS (PODCASTS & VIDEOS LONGOS)
 * ============================================================================ */

const VALID_RESOLVE_MARKER_COLORS = [
  'Blue', 'Cyan', 'Green', 'Yellow', 'Red', 'Pink', 'Purple', 'Fuchsia',
  'Rose', 'Lavender', 'Sky', 'Mint', 'Lemon', 'Sand', 'Cocoa', 'Cream'
];

// Guarda em memória (e persiste em Documentos/LancaAI/cortes_ranges.json) o intervalo exato
// [startFrame, endFrame] de cada timeline duplicada na Etapa 2 para o Deliver usar MarkIn/MarkOut
// caso um clipe longo (multicam/áudio contínuo) ultrapasse as bordas do corte.
const cortesRangeHintsMemory = {};

function getCortesRangeHintsPath() {
  return path.join(getDataDirectory(), 'cortes_ranges.json');
}

function saveCorteRangeHint(timelineName, rangeInfo) {
  if (!timelineName || !rangeInfo) return;
  cortesRangeHintsMemory[timelineName] = rangeInfo;
  try {
    const filePath = getCortesRangeHintsPath();
    let existing = {};
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (parsed && typeof parsed === 'object') existing = parsed;
      } catch (_err) {
        existing = {};
      }
    }
    existing[timelineName] = rangeInfo;
    fs.writeFileSync(filePath, JSON.stringify(existing, null, 2), 'utf8');
  } catch (_err) {
    // Falha silenciosa em disco — mantém em memória
  }
}

function getCorteRangeHint(timelineName) {
  if (!timelineName) return null;
  if (cortesRangeHintsMemory[timelineName]) {
    return cortesRangeHintsMemory[timelineName];
  }
  try {
    const filePath = getCortesRangeHintsPath();
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed[timelineName]) {
        cortesRangeHintsMemory[timelineName] = parsed[timelineName];
        return parsed[timelineName];
      }
    }
  } catch (_err) {
    // Ignora erro de leitura
  }
  return null;
}

function getTimelineFpsInfo(project, timeline) {
  let rawFps =
    (timeline && typeof timeline.GetSetting === 'function' && timeline.GetSetting('timelineFrameRate')) ||
    (project && typeof project.GetSetting === 'function' && project.GetSetting('timelineFrameRate')) ||
    '24';
  const fps = parseFloat(String(rawFps).replace(/[^\d.]/g, '')) || 24;
  const tcRate = Math.max(1, Math.round(fps));
  const startTc =
    (timeline && typeof timeline.GetStartTimecode === 'function' && String(timeline.GetStartTimecode() || '')) ||
    '01:00:00:00';
  const isDropFrame = startTc.indexOf(';') !== -1;
  return { fps: fps, tcRate: tcRate, startTc: startTc, isDropFrame: isDropFrame };
}

function framesToTimecode(frameNumber, fps, isDropFrame) {
  const rate = Math.max(1, Math.round(Number(fps) || 24));
  const safeFrame = Math.max(0, Math.round(Number(frameNumber) || 0));
  let displayFrame = safeFrame;

  if (isDropFrame && (rate === 30 || rate === 60)) {
    const dropFrames = rate === 60 ? 4 : 2;
    const framesPer10Min = rate * 60 * 10 - dropFrames * 9;
    const framesPerMin = rate * 60 - dropFrames;
    const tenMinChunks = Math.floor(safeFrame / framesPer10Min);
    const rem = safeFrame % framesPer10Min;
    const addedFrames =
      rem < dropFrames
        ? dropFrames * 9 * tenMinChunks
        : dropFrames * 9 * tenMinChunks + dropFrames * Math.floor((rem - dropFrames) / framesPerMin);
    displayFrame = safeFrame + addedFrames;
  }

  const framesPerHour = 3600 * rate;
  const framesPerMin = 60 * rate;

  const hh = Math.floor(displayFrame / framesPerHour);
  const remAfterH = displayFrame % framesPerHour;
  const mm = Math.floor(remAfterH / framesPerMin);
  const remAfterM = remAfterH % framesPerMin;
  const ss = Math.floor(remAfterM / rate);
  const ff = remAfterM % rate;

  const pad2 = function (n) {
    return String(n).padStart(2, '0');
  };
  const sep = isDropFrame ? ';' : ':';
  return pad2(hh) + ':' + pad2(mm) + ':' + pad2(ss) + sep + pad2(ff);
}

function resolveCutFrameBounds(corte, fps, defaultStartFrame, isDropFrame) {
  let startFrame = Number(corte && corte.startFrame);
  let endFrame = Number(corte && corte.endFrame);

  if (!Number.isFinite(startFrame) && corte && corte.startTc) {
    startFrame = parseTimecodeToFrames(String(corte.startTc), fps, isDropFrame);
  }
  if (!Number.isFinite(endFrame) && corte && corte.endTc) {
    endFrame = parseTimecodeToFrames(String(corte.endTc), fps, isDropFrame);
  }

  if (!Number.isFinite(startFrame)) startFrame = Number(defaultStartFrame) || 0;
  if (!Number.isFinite(endFrame)) endFrame = startFrame + Math.max(1, Math.round(fps || 24));

  startFrame = Math.max(0, Math.round(startFrame));
  endFrame = Math.max(startFrame + 1, Math.round(endFrame));
  return { startFrame: startFrame, endFrame: endFrame };
}

function findTimelineByName(project, timelineName) {
  if (!project || !timelineName || typeof project.GetTimelineCount !== 'function') return null;
  const target = String(timelineName).trim();
  const count = Number(project.GetTimelineCount()) || 0;
  for (let i = 1; i <= count; i++) {
    const tl = typeof project.GetTimelineByIndex === 'function' ? project.GetTimelineByIndex(i) : null;
    if (tl && typeof tl.GetName === 'function' && String(tl.GetName()) === target) {
      return tl;
    }
  }
  return null;
}

function listProjectTimelineNames(project) {
  const names = [];
  if (!project || typeof project.GetTimelineCount !== 'function') return names;
  const count = Number(project.GetTimelineCount()) || 0;
  for (let i = 1; i <= count; i++) {
    const tl = typeof project.GetTimelineByIndex === 'function' ? project.GetTimelineByIndex(i) : null;
    if (tl && typeof tl.GetName === 'function') {
      names.push(String(tl.GetName()));
    }
  }
  return names;
}

function makeUniqueCutTimelineName(project, indexOneBased, rawTitle) {
  const numStr = String(Math.max(1, indexOneBased)).padStart(2, '0');
  const shortTitle = sanitizePathSegment(rawTitle || '', 'Corte', 34);
  const baseName = 'CORTE_' + numStr + '_' + shortTitle;

  let candidate = baseName;
  let suffix = 2;
  while (findTimelineByName(project, candidate) && suffix < 200) {
    candidate = baseName + '_' + suffix;
    suffix++;
  }
  return candidate;
}

function findMediaPoolTimelineItem(mediaPool, timelineName) {
  if (!mediaPool || !timelineName || typeof mediaPool.GetRootFolder !== 'function') return null;
  const root = mediaPool.GetRootFolder();
  if (!root) return null;

  const stack = [root];
  const visited = new Set();

  while (stack.length > 0) {
    const folder = stack.pop();
    if (!folder || visited.has(folder)) continue;
    visited.add(folder);

    try {
      const clips = (typeof folder.GetClipList === 'function' && folder.GetClipList()) || [];
      for (let i = 0; i < clips.length; i++) {
        const clip = clips[i];
        if (!clip || typeof clip.GetName !== 'function') continue;
        if (String(clip.GetName()) === String(timelineName)) {
          const clipType =
            typeof clip.GetClipProperty === 'function'
              ? String(clip.GetClipProperty('Type') || '').toLowerCase()
              : '';
          if (!clipType || clipType.indexOf('timeline') !== -1) {
            return clip;
          }
        }
      }
      const subs = (typeof folder.GetSubFolderList === 'function' && folder.GetSubFolderList()) || [];
      for (let j = 0; j < subs.length; j++) {
        stack.push(subs[j]);
      }
    } catch (_err) {
      // Continua varredura das demais pastas
    }
  }

  return null;
}

function collectAllVideoClipsInTimeline(timeline) {
  const clips = [];
  if (!timeline || typeof timeline.GetTrackCount !== 'function' || typeof timeline.GetItemListInTrack !== 'function') {
    return clips;
  }
  const videoTracks = Number(timeline.GetTrackCount('video')) || 0;
  for (let t = 1; t <= videoTracks; t++) {
    const items = timeline.GetItemListInTrack('video', t) || [];
    for (let i = 0; i < items.length; i++) {
      if (items[i]) clips.push(items[i]);
    }
  }
  return clips;
}

function isSafeExportDirectory(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return false;
  const resolved = path.resolve(dirPath.trim());
  const parsed = path.parse(resolved);
  if (!resolved || resolved === parsed.root) return false;
  const cmp = normalizeFsPathForCompare(resolved);
  const blocked = [
    'C:\\Windows',
    'C:\\Program Files',
    'C:\\Program Files (x86)',
    'C:\\Users'
  ].map(normalizeFsPathForCompare);
  return blocked.indexOf(cmp) === -1;
}

function validateOptionalFileWithExt(rawPath, expectedExt, label) {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) return '';
  const resolved = path.resolve(trimmed);
  if (path.extname(resolved).toLowerCase() !== expectedExt) {
    throw new Error(label + ' inválido: selecione um arquivo ' + expectedExt + '.');
  }
  if (!fs.existsSync(resolved)) {
    throw new Error(label + ' não encontrado no disco: ' + resolved);
  }
  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(label + ' precisa ser um arquivo regular válido.');
  }
  return resolved;
}

/**
 * 1) "cortes-extrair-transcricao"
 * Lê os itens da faixa de legenda 1 da timeline ativa. Se estiver vazia e gerarSeVazio === true,
 * aciona timeline.CreateSubtitlesFromAudio() (nativo do DaVinci Resolve Studio) e relê os itens.
 */
ipcMain.handle('cortes-extrair-transcricao', async function (_event, payload) {
  try {
    const data = payload && typeof payload === 'object' ? payload : {};
    const gerarSeVazio = Boolean(data.gerarSeVazio);
    const trackIndex = Math.max(1, parseInt(data.trackIndex, 10) || 1);

    const { project, timeline } = getActiveSession();
    const timelineName = (typeof timeline.GetName === 'function' && String(timeline.GetName())) || 'Timeline';
    const fpsInfo = getTimelineFpsInfo(project, timeline);
    const timelineStartFrame =
      (typeof timeline.GetStartFrame === 'function' && parseInt(timeline.GetStartFrame(), 10)) || 0;
    const timelineEndFrame =
      (typeof timeline.GetEndFrame === 'function' && parseInt(timeline.GetEndFrame(), 10)) || timelineStartFrame;

    function readSubtitleItems(tl, preferredTrack) {
      if (!tl || typeof tl.GetItemListInTrack !== 'function') return [];
      let subTrackCount = 0;
      try {
        subTrackCount = typeof tl.GetTrackCount === 'function' ? Number(tl.GetTrackCount('subtitle')) || 0 : 0;
      } catch (_cntErr) {
        subTrackCount = 0;
      }
      if (subTrackCount < 1) return [];

      if (preferredTrack >= 1 && preferredTrack <= subTrackCount) {
        try {
          const list = tl.GetItemListInTrack('subtitle', preferredTrack) || [];
          if (list.length > 0) return list;
        } catch (_prefErr) {
          // Faixa preferida indisponível; tenta demais faixas de legenda
        }
      }

      for (let t = 1; t <= subTrackCount; t++) {
        if (t === preferredTrack) continue;
        try {
          const alt = tl.GetItemListInTrack('subtitle', t) || [];
          if (alt.length > 0) return alt;
        } catch (_altErr) {
          // Ignora faixa indisponível
        }
      }
      return [];
    }

    let rawItems = readSubtitleItems(timeline, trackIndex);
    let gerouLegendaAgora = false;

    if (rawItems.length === 0 && gerarSeVazio) {
      if (typeof timeline.CreateSubtitlesFromAudio !== 'function') {
        throw new Error(
          'Esta versão do DaVinci Resolve não expõe CreateSubtitlesFromAudio() via API. Gere as legendas manualmente em Timeline > Create Subtitles from Audio e clique novamente.'
        );
      }
      const created = timeline.CreateSubtitlesFromAudio();
      gerouLegendaAgora = Boolean(created);
      rawItems = readSubtitleItems(timeline, trackIndex);
    }

    const legendas = [];
    for (let i = 0; i < rawItems.length; i++) {
      const item = rawItems[i];
      if (!item) continue;
      const sFrame = typeof item.GetStart === 'function' ? Math.round(Number(item.GetStart()) || 0) : 0;
      const eFrame = typeof item.GetEnd === 'function' ? Math.round(Number(item.GetEnd()) || 0) : sFrame;
      const text = typeof item.GetName === 'function' ? String(item.GetName() || '').trim() : '';
      if (!text) continue;

      legendas.push({
        startFrame: sFrame,
        endFrame: eFrame,
        startTc: framesToTimecode(sFrame, fpsInfo.fps, fpsInfo.isDropFrame),
        endTc: framesToTimecode(eFrame, fpsInfo.fps, fpsInfo.isDropFrame),
        text: text
      });
    }

    legendas.sort(function (a, b) {
      return a.startFrame - b.startFrame;
    });

    const textoFormatado = legendas
      .map(function (seg) {
        return '[' + seg.startTc + ' - ' + seg.endTc + '] ' + seg.text;
      })
      .join('\n');

    return {
      ok: true,
      timelineName: timelineName,
      fps: fpsInfo.fps,
      startFrame: timelineStartFrame,
      endFrame: timelineEndFrame,
      startTimecode: fpsInfo.startTc,
      gerouLegendaAgora: gerouLegendaAgora,
      totalItens: legendas.length,
      legendas: legendas,
      textoFormatado: textoFormatado
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

/**
 * 2) "cortes-ir-para-timecode"
 * Move a agulha da timeline ativa imediatamente para o timecode informado.
 */
ipcMain.handle('cortes-ir-para-timecode', async function (_event, payload) {
  try {
    const data = payload && typeof payload === 'object' ? payload : {};
    const { project, timeline } = getActiveSession();
    const fpsInfo = getTimelineFpsInfo(project, timeline);

    let targetTc = String(data.timecode || '').trim();
    if (!targetTc && Number.isFinite(Number(data.frame))) {
      targetTc = framesToTimecode(Number(data.frame), fpsInfo.fps, fpsInfo.isDropFrame);
    }

    if (!targetTc) {
      throw new Error('Informe um timecode válido (ex.: 01:02:15:00) para mover a agulha.');
    }

    if (typeof timeline.SetCurrentTimecode !== 'function') {
      throw new Error('A API do DaVinci Resolve não permite mover a agulha nesta timeline.');
    }

    let moved = Boolean(timeline.SetCurrentTimecode(targetTc));
    // Fallback se a timeline usar separador drop-frame (;) vs non-drop (:)
    if (!moved && targetTc.indexOf(':') !== -1) {
      const altTc = fpsInfo.isDropFrame
        ? targetTc.replace(/:(\d{2})$/, ';$1')
        : targetTc.replace(/;(\d{2})$/, ':$1');
      if (altTc !== targetTc) {
        moved = Boolean(timeline.SetCurrentTimecode(altTc));
        if (moved) targetTc = altTc;
      }
    }

    if (!moved) {
      throw new Error('Não foi possível posicionar a agulha em "' + targetTc + '". Verifique se o timecode está dentro da timeline ativa.');
    }

    return {
      ok: true,
      timecode: targetTc,
      moved: true
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

/**
 * 2b) "cortes-obter-agulha"
 * Lê a posição exata da agulha (timecode e frame) e os metadados da timeline ativa
 * (fps, drop-frame, startFrame, endFrame) para sincronizar arquivos .TXT/.SRT e capturar In/Out com 1 clique.
 */
ipcMain.handle('cortes-obter-agulha', async function () {
  try {
    const { project, timeline } = getActiveSession();
    const timelineName = (typeof timeline.GetName === 'function' && String(timeline.GetName())) || 'Timeline';
    const fpsInfo = getTimelineFpsInfo(project, timeline);
    const startFrame =
      (typeof timeline.GetStartFrame === 'function' && parseInt(timeline.GetStartFrame(), 10)) || 0;
    const endFrame =
      (typeof timeline.GetEndFrame === 'function' && parseInt(timeline.GetEndFrame(), 10)) || startFrame;
    const playheadFrame = getCurrentPlayheadRecordFrame(project, timeline);
    const currentTcRaw =
      typeof timeline.GetCurrentTimecode === 'function' ? String(timeline.GetCurrentTimecode() || '').trim() : '';
    const timecode = currentTcRaw || framesToTimecode(playheadFrame, fpsInfo.fps, fpsInfo.isDropFrame);

    return {
      ok: true,
      timelineName: timelineName,
      timecode: timecode,
      frame: playheadFrame,
      fps: fpsInfo.fps,
      isDropFrame: fpsInfo.isDropFrame,
      startFrame: startFrame,
      endFrame: endFrame,
      startTimecode: fpsInfo.startTc
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

/**
 * 3) "cortes-marcar-timeline"
 * Cria Markers coloridos (padrão Yellow) na timeline master para cada corte aprovado.
 */
ipcMain.handle('cortes-marcar-timeline', async function (_event, payload) {
  try {
    const data = payload && typeof payload === 'object' ? payload : {};
    const cortes = Array.isArray(data.cortes)
      ? data.cortes
      : Array.isArray(data.cortesAprovados)
        ? data.cortesAprovados
        : Array.isArray(payload)
          ? payload
          : [];

    if (cortes.length === 0) {
      throw new Error('Nenhum corte aprovado recebido para marcar na timeline.');
    }

    const { project, timeline } = getActiveSession();
    if (typeof timeline.AddMarker !== 'function') {
      throw new Error('A API do DaVinci Resolve não expõe AddMarker na timeline ativa.');
    }

    const fpsInfo = getTimelineFpsInfo(project, timeline);
    const timelineStartFrame =
      (typeof timeline.GetStartFrame === 'function' && parseInt(timeline.GetStartFrame(), 10)) || 0;

    let totalMarcados = 0;
    const markersCriados = [];
    const avisos = [];

    for (let i = 0; i < cortes.length; i++) {
      const corte = cortes[i] || {};
      const bounds = resolveCutFrameBounds(corte, fpsInfo.fps, timelineStartFrame, fpsInfo.isDropFrame);
      const frameOffset = Math.max(0, bounds.startFrame - timelineStartFrame);
      const durationFrames = Math.max(1, bounds.endFrame - bounds.startFrame);

      const titulo = String(corte.titulo || corte.title || ('Corte ' + (i + 1))).trim().slice(0, 120);
      const gancho = String(corte.gancho || corte.hook || corte.note || '').trim().slice(0, 500);
      const requestedColor = String(corte.color || 'Yellow').trim();
      const color = VALID_RESOLVE_MARKER_COLORS.indexOf(requestedColor) !== -1 ? requestedColor : 'Yellow';

      let added = Boolean(timeline.AddMarker(frameOffset, color, titulo, gancho, durationFrames));
      if (!added && typeof timeline.DeleteMarkerAtFrame === 'function') {
        try {
          timeline.DeleteMarkerAtFrame(frameOffset);
          added = Boolean(timeline.AddMarker(frameOffset, color, titulo, gancho, durationFrames));
        } catch (_retryErr) {
          added = false;
        }
      }

      if (added) {
        totalMarcados++;
        markersCriados.push({
          index: i + 1,
          titulo: titulo,
          frameOffset: frameOffset,
          durationFrames: durationFrames,
          startTc: framesToTimecode(bounds.startFrame, fpsInfo.fps, fpsInfo.isDropFrame),
          color: color
        });
      } else {
        avisos.push('Não foi possível criar marker para "' + titulo + '" no offset ' + frameOffset + '.');
      }
    }

    return {
      ok: true,
      totalMarcados: totalMarcados,
      totalSolicitados: cortes.length,
      markersCriados: markersCriados,
      avisos: avisos,
      mensagem: totalMarcados + ' marker(s) criado(s) na timeline master!'
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

/**
 * 4) "cortes-executar-etapa2-timelines"
 * Cria uma timeline dedicada para cada corte aprovado (duplicando a master para preservar multicam,
 * com fallback para CreateEmptyTimeline + inserção do trecho), aplica 1080x1920 opcional e gera
 * legendas nativas opcionalmente.
 */
ipcMain.handle('cortes-executar-etapa2-timelines', async function (_event, payload) {
  try {
    const data = payload && typeof payload === 'object' ? payload : {};
    const cortesAprovados = Array.isArray(data.cortesAprovados) ? data.cortesAprovados : [];
    const gerarLegendaNativa = Boolean(data.gerarLegendaNativa);
    const formatoVertical = Boolean(data.formatoVertical);

    if (cortesAprovados.length === 0) {
      throw new Error('Selecione e aprove pelo menos um corte antes de gerar as timelines.');
    }

    const { project, timeline: masterTimeline, mediaPool } = getActiveSession();
    const masterName =
      (typeof masterTimeline.GetName === 'function' && String(masterTimeline.GetName())) || 'Master';
    const fpsInfo = getTimelineFpsInfo(project, masterTimeline);
    const masterStartFrame =
      (typeof masterTimeline.GetStartFrame === 'function' && parseInt(masterTimeline.GetStartFrame(), 10)) || 0;
    const masterEndFrame =
      (typeof masterTimeline.GetEndFrame === 'function' && parseInt(masterTimeline.GetEndFrame(), 10)) || 0;
    const masterPoolItem = findMediaPoolTimelineItem(mediaPool, masterName);

    const timelinesCriadas = [];
    const detalhes = [];
    const avisos = [];

    for (let i = 0; i < cortesAprovados.length; i++) {
      const corte = cortesAprovados[i] || {};
      const bounds = resolveCutFrameBounds(corte, fpsInfo.fps, masterStartFrame, fpsInfo.isDropFrame);
      if (masterEndFrame > masterStartFrame) {
        bounds.startFrame = Math.max(masterStartFrame, Math.min(masterEndFrame - 1, bounds.startFrame));
        bounds.endFrame = Math.max(bounds.startFrame + 1, Math.min(masterEndFrame, bounds.endFrame));
      }
      const rawTitle = String(corte.titulo || corte.title || ('Corte_' + (i + 1))).trim();
      const cutTimelineName = makeUniqueCutTimelineName(project, i + 1, rawTitle);

      let cutTl = null;
      let metodo = '';

      // Caminho principal (frame-exato): cria timeline limpa e insere SOMENTE o trecho [In -> Out] exato da Master
      // (resolve o problema clássico de sobrar o episódio bruto inteiro de 2h dentro do corte).
      if (
        masterPoolItem &&
        typeof mediaPool.CreateEmptyTimeline === 'function' &&
        typeof mediaPool.AppendToTimeline === 'function'
      ) {
        try {
          const exactTl = mediaPool.CreateEmptyTimeline(cutTimelineName);
          if (exactTl) {
            if (typeof project.SetCurrentTimeline === 'function') {
              project.SetCurrentTimeline(exactTl);
            }
            const offsetStart = Math.max(0, bounds.startFrame - masterStartFrame);
            const offsetEndExclusive = Math.max(offsetStart + 1, bounds.endFrame - masterStartFrame);
            const offsetEndInclusive = Math.max(offsetStart, offsetEndExclusive - 1);
            const appended = mediaPool.AppendToTimeline([
              {
                mediaPoolItem: masterPoolItem,
                startFrame: offsetStart,
                endFrame: offsetEndInclusive
              }
            ]);
            let vItems = [];
            let aItems = [];
            try {
              const vCount = typeof exactTl.GetTrackCount === 'function' ? Number(exactTl.GetTrackCount('video')) || 0 : 0;
              if (vCount >= 1 && typeof exactTl.GetItemListInTrack === 'function') {
                vItems = exactTl.GetItemListInTrack('video', 1) || [];
              }
            } catch (_vErr) {
              vItems = [];
            }
            try {
              const aCount = typeof exactTl.GetTrackCount === 'function' ? Number(exactTl.GetTrackCount('audio')) || 0 : 0;
              if (aCount >= 1 && typeof exactTl.GetItemListInTrack === 'function') {
                aItems = exactTl.GetItemListInTrack('audio', 1) || [];
              }
            } catch (_aErr) {
              aItems = [];
            }
            if ((Array.isArray(appended) && appended.length > 0) || vItems.length > 0 || aItems.length > 0) {
              cutTl = exactTl;
              metodo = 'exact_subclip';
              saveCorteRangeHint(cutTimelineName, {
                startFrame: null,
                endFrame: null,
                fps: fpsInfo.fps,
                method: 'exact_subclip'
              });
            } else {
              // Limpa timeline vazia antes de cair para o fallback DuplicateTimeline
              try {
                if (typeof project.SetCurrentTimeline === 'function') {
                  project.SetCurrentTimeline(masterTimeline);
                }
                if (typeof mediaPool.DeleteTimelines === 'function') {
                  mediaPool.DeleteTimelines([exactTl]);
                }
              } catch (_cleanupErr) {
                // Ignora erro de limpeza
              }
            }
          }
        } catch (_exactErr) {
          cutTl = null;
        }
      }

      // Fallback seguro: duplica a timeline master, limpa clipes externos e registra o MarkIn/MarkOut exato para o Deliver
      if (!cutTl && typeof masterTimeline.DuplicateTimeline === 'function') {
        try {
          cutTl = masterTimeline.DuplicateTimeline(cutTimelineName);
          if (cutTl) metodo = 'duplicate';
        } catch (_dupErr) {
          cutTl = null;
        }
      }

      if (!cutTl) {
        avisos.push('Não foi possível criar a timeline "' + cutTimelineName + '" no DaVinci Resolve.');
        continue;
      }

      if (metodo === 'duplicate') {
        if (typeof project.SetCurrentTimeline === 'function') {
          project.SetCurrentTimeline(cutTl);
        }

        // Remove todos os itens totalmente fora do intervalo [startFrame, endFrame]
        const outsideItems = [];
        const trackTypes = ['video', 'audio', 'subtitle'];
        for (let tt = 0; tt < trackTypes.length; tt++) {
          const trackType = trackTypes[tt];
          const trackCount =
            typeof cutTl.GetTrackCount === 'function' ? Number(cutTl.GetTrackCount(trackType)) || 0 : 0;
          for (let t = 1; t <= trackCount; t++) {
            const items =
              (typeof cutTl.GetItemListInTrack === 'function' && cutTl.GetItemListInTrack(trackType, t)) || [];
            for (let k = 0; k < items.length; k++) {
              const item = items[k];
              if (!item) continue;
              const iStart = typeof item.GetStart === 'function' ? Number(item.GetStart()) : 0;
              const iEnd = typeof item.GetEnd === 'function' ? Number(item.GetEnd()) : 0;
              if (iEnd <= bounds.startFrame || iStart >= bounds.endFrame) {
                outsideItems.push(item);
              }
            }
          }
        }

        if (outsideItems.length > 0 && typeof cutTl.DeleteClips === 'function') {
          try {
            cutTl.DeleteClips(outsideItems, false);
          } catch (_delErr) {
            avisos.push('Não foi possível remover parte dos clipes fora do corte em "' + cutTimelineName + '".');
          }
        }

        const startTc = framesToTimecode(bounds.startFrame, fpsInfo.fps, fpsInfo.isDropFrame);
        if (typeof cutTl.SetCurrentTimecode === 'function') {
          try {
            cutTl.SetCurrentTimecode(startTc);
          } catch (_tcErr) {
            // Ignora
          }
        }
        saveCorteRangeHint(cutTimelineName, {
          startFrame: bounds.startFrame,
          endFrame: bounds.endFrame,
          fps: fpsInfo.fps,
          method: 'duplicate'
        });
      }

      // Aplica formato vertical 9:16 (1080x1920) se solicitado
      let verticalAplicado = false;
      if (formatoVertical && typeof cutTl.SetSetting === 'function') {
        try {
          cutTl.SetSetting('useCustomSettings', '1');
          const wOk = cutTl.SetSetting('timelineResolutionWidth', '1080');
          const hOk = cutTl.SetSetting('timelineResolutionHeight', '1920');
          verticalAplicado = Boolean(wOk && hOk);
        } catch (_resErr) {
          avisos.push('Não foi possível alterar resolução para 1080x1920 em "' + cutTimelineName + '".');
        }
      }

      // Gera legendas nativas na timeline do corte se solicitado
      let legendaGerada = false;
      if (gerarLegendaNativa) {
        if (typeof cutTl.CreateSubtitlesFromAudio === 'function') {
          try {
            if (typeof project.SetCurrentTimeline === 'function') {
              project.SetCurrentTimeline(cutTl);
            }
            legendaGerada = Boolean(cutTl.CreateSubtitlesFromAudio());
          } catch (_subErr) {
            avisos.push('Falha ao gerar legendas automáticas em "' + cutTimelineName + '".');
          }
        } else {
          avisos.push('CreateSubtitlesFromAudio não disponível para "' + cutTimelineName + '".');
        }
      }

      timelinesCriadas.push(cutTimelineName);
      detalhes.push({
        name: cutTimelineName,
        titulo: rawTitle,
        startFrame: bounds.startFrame,
        endFrame: bounds.endFrame,
        startTc: framesToTimecode(bounds.startFrame, fpsInfo.fps, fpsInfo.isDropFrame),
        endTc: framesToTimecode(bounds.endFrame, fpsInfo.fps, fpsInfo.isDropFrame),
        metodo: metodo,
        verticalAplicado: verticalAplicado,
        legendaGerada: legendaGerada
      });
    }

    // Restaura a timeline master ao final para manter o fluxo organizado
    try {
      if (typeof project.SetCurrentTimeline === 'function') {
        project.SetCurrentTimeline(masterTimeline);
      }
    } catch (_restoreErr) {
      // Ignora
    }

    return {
      ok: true,
      masterTimelineName: masterName,
      timelinesCriadas: timelinesCriadas,
      detalhes: detalhes,
      avisos: avisos,
      mensagem:
        timelinesCriadas.length +
        ' timeline(s) de corte criada(s) com sucesso!' +
        (avisos.length > 0 ? ' (' + avisos.length + ' aviso(s)).' : '')
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

/**
 * 5) "cortes-executar-etapa3-color"
 * Percorre cada timeline de corte criada e aplica o .drx e/ou .cube escolhido em todos os clipes
 * de vídeo da timeline, reutilizando a mesma lógica segura de NodeGraph/LUT de "aplicar-color-davinci".
 */
ipcMain.handle('cortes-executar-etapa3-color', async function (_event, payload) {
  try {
    const data = payload && typeof payload === 'object' ? payload : {};
    const timelineNames = Array.isArray(data.timelineNames)
      ? data.timelineNames.map(function (n) { return String(n || '').trim(); }).filter(Boolean)
      : [];
    const nodeIndexLut = Math.max(1, parseInt(data.nodeIndexLut, 10) || 1);
    const ativarTextura = Boolean(data.ativarTextura);
    const nodeIndexTextura = parseInt(data.nodeIndexTextura, 10) || 0;

    if (timelineNames.length === 0) {
      throw new Error('Informe pelo menos uma timeline de corte para aplicar o Color.');
    }

    const drxPath = validateOptionalFileWithExt(data.drxPath, '.drx', 'PowerGrade (.drx)');
    const lutPath = validateOptionalFileWithExt(data.lutPath, '.cube', 'LUT (.cube)');

    if (!drxPath && !lutPath) {
      throw new Error('Escolha um PowerGrade (.drx) e/ou uma LUT (.cube) para aplicar nos cortes.');
    }

    const { project, timeline: originalTimeline } = getActiveSession();

    // Prepara a LUT .cube no diretório oficial do Resolve (mesma estratégia segura do aplicar-color-davinci)
    let relativeLutPath = '';
    let resolveLutPath = '';
    if (lutPath) {
      const resolveLutRoot = getResolveLutRootDirectory();
      const resolveLutBase = path.dirname(resolveLutRoot); // .../Support/LUT
      const cmpLut = normalizeFsPathForCompare(lutPath);
      const cmpBase = normalizeFsPathForCompare(resolveLutBase);

      if (cmpLut.startsWith(cmpBase + path.sep)) {
        resolveLutPath = lutPath;
        relativeLutPath = path.relative(resolveLutBase, lutPath).replace(/\\/g, '/');
      } else {
        try {
          const cortesLutDir = path.join(resolveLutRoot, '_Ativos', 'Cortes');
          if (!fs.existsSync(cortesLutDir)) {
            fs.mkdirSync(cortesLutDir, { recursive: true });
          }
          const safeFile = sanitizeLutName(path.basename(lutPath, '.cube')) + '.cube';
          resolveLutPath = path.join(cortesLutDir, safeFile);
          fs.copyFileSync(lutPath, resolveLutPath);
          relativeLutPath = 'LancaAI/_Ativos/Cortes/' + safeFile;
        } catch (_copyErr) {
          resolveLutPath = '';
          relativeLutPath = '';
        }
      }

      if (typeof project.RefreshLUTList === 'function') {
        project.RefreshLUTList();
      }
    }

    let timelinesProcessadas = 0;
    let totalClipesColoridos = 0;
    let drxAplicadosTotal = 0;
    let lutAplicadosTotal = 0;
    const detalhes = [];
    const falhas = [];

    for (let i = 0; i < timelineNames.length; i++) {
      const tlName = timelineNames[i];
      const tl = findTimelineByName(project, tlName);
      if (!tl) {
        falhas.push({ timelineName: tlName, error: 'Timeline não encontrada no projeto atual.' });
        continue;
      }

      if (typeof project.SetCurrentTimeline === 'function') {
        project.SetCurrentTimeline(tl);
      }

      const clips = collectAllVideoClipsInTimeline(tl);
      let drxCount = 0;
      let lutCount = 0;
      let skippedCount = 0;

      for (let c = 0; c < clips.length; c++) {
        const clip = clips[c];
        let graph = clip && typeof clip.GetNodeGraph === 'function' ? clip.GetNodeGraph() : null;
        if (!graph || typeof graph.SetLUT !== 'function') {
          skippedCount++;
          continue;
        }

        let drxAppliedClip = false;
        if (drxPath) {
          if (typeof graph.ApplyGradeFromDRX === 'function') {
            try {
              drxAppliedClip = Boolean(graph.ApplyGradeFromDRX(drxPath, 0));
            } catch (_gErr) {
              drxAppliedClip = false;
            }
          }
          if (!drxAppliedClip && typeof tl.ApplyGradeFromDRX === 'function') {
            try {
              drxAppliedClip = Boolean(tl.ApplyGradeFromDRX(drxPath, 0, [clip]));
            } catch (_tErr) {
              drxAppliedClip = false;
            }
          }
          if (drxAppliedClip) {
            drxCount++;
            if (typeof clip.GetNodeGraph === 'function') {
              const refreshed = clip.GetNodeGraph();
              if (refreshed) graph = refreshed;
            }
          }
        }

        let lutAppliedClip = false;
        if (lutPath) {
          try {
            graph.SetLUT(nodeIndexLut, '');
          } catch (_clearErr) {
            // Nó estava vazio
          }

          if (relativeLutPath) {
            lutAppliedClip = Boolean(graph.SetLUT(nodeIndexLut, relativeLutPath));
          }
          if (!lutAppliedClip && resolveLutPath) {
            lutAppliedClip = Boolean(graph.SetLUT(nodeIndexLut, resolveLutPath));
          }
          if (!lutAppliedClip) {
            lutAppliedClip = Boolean(graph.SetLUT(nodeIndexLut, lutPath));
          }
          if (lutAppliedClip) {
            lutCount++;
          }
        }

        if (drxAppliedClip && nodeIndexTextura > 0 && typeof graph.SetNodeEnabled === 'function') {
          try {
            graph.SetNodeEnabled(nodeIndexTextura, ativarTextura);
          } catch (_texErr) {
            // Ignora
          }
        }

        if (drxAppliedClip || lutAppliedClip) {
          totalClipesColoridos++;
        }
      }

      timelinesProcessadas++;
      drxAplicadosTotal += drxCount;
      lutAplicadosTotal += lutCount;
      detalhes.push({
        timelineName: tlName,
        totalClipes: clips.length,
        drxAplicados: drxCount,
        lutAplicados: lutCount,
        ignorados: skippedCount
      });
    }

    // Restaura timeline original
    try {
      if (originalTimeline && typeof project.SetCurrentTimeline === 'function') {
        project.SetCurrentTimeline(originalTimeline);
      }
    } catch (_restoreErr) {
      // Ignora
    }

    return {
      ok: true,
      timelinesProcessadas: timelinesProcessadas,
      totalClipesColoridos: totalClipesColoridos,
      drxAplicadosTotal: drxAplicadosTotal,
      lutAplicadosTotal: lutAplicadosTotal,
      detalhes: detalhes,
      falhas: falhas,
      mensagem:
        'Color aplicado em ' +
        timelinesProcessadas +
        ' timeline(s) (' +
        totalClipesColoridos +
        ' clipe(s) atualizado(s))!'
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

/**
 * 6a) "cortes-listar-presets-render"
 * Lista os presets de renderização disponíveis no projeto do DaVinci Resolve e sugere
 * a pasta <pastaProjeto>/CORTES_EXPORT.
 */
ipcMain.handle('cortes-listar-presets-render', async function () {
  try {
    const { project, timeline, mediaPool } = getActiveSession();
    const baseDir = discoverBaseMediaDirectory(timeline, mediaPool);
    const suggestedTargetDir = path.join(baseDir, 'CORTES_EXPORT');

    let presets = [];
    if (typeof project.GetRenderPresetList === 'function') {
      const rawPresets = project.GetRenderPresetList();
      if (Array.isArray(rawPresets)) {
        presets = rawPresets.map(function (p) { return String(p || '').trim(); }).filter(Boolean);
      } else if (rawPresets && typeof rawPresets === 'object') {
        presets = Object.values(rawPresets).map(function (p) { return String(p || '').trim(); }).filter(Boolean);
      }
    }

    const allTimelines = listProjectTimelineNames(project);
    const cutTimelines = allTimelines.filter(function (name) {
      return /^CORTE_/i.test(name);
    });

    return {
      ok: true,
      presets: presets,
      suggestedTargetDir: suggestedTargetDir,
      pastaProjeto: baseDir,
      currentTimelineName: (typeof timeline.GetName === 'function' && String(timeline.GetName())) || '',
      cutTimelines: cutTimelines,
      allTimelines: allTimelines
    };
  } catch (err) {
    return {
      ok: false,
      presets: [],
      error: err && err.message ? err.message : String(err)
    };
  }
});

/**
 * 6b) "cortes-executar-etapa4-render"
 * Cria a pasta de destino e enfileira um Render Job no Deliver para cada timeline de corte,
 * carregando o preset escolhido e configurando TargetDir e CustomName.
 */
ipcMain.handle('cortes-executar-etapa4-render', async function (_event, payload) {
  try {
    const data = payload && typeof payload === 'object' ? payload : {};
    const timelineNames = Array.isArray(data.timelineNames)
      ? data.timelineNames.map(function (n) { return String(n || '').trim(); }).filter(Boolean)
      : [];
    const presetName = String(data.presetName || '').trim();
    const targetDirRaw = String(data.targetDir || '').trim();

    if (timelineNames.length === 0) {
      throw new Error('Informe pelo menos uma timeline de corte para enviar à fila de renderização.');
    }
    if (!targetDirRaw) {
      throw new Error('Informe a pasta de destino (TargetDir) para exportar os cortes.');
    }

    const resolvedTargetDir = path.resolve(targetDirRaw);
    if (!isSafeExportDirectory(resolvedTargetDir)) {
      throw new Error('Escolha uma pasta de exportação válida (não a raiz do disco ou pasta de sistema).');
    }

    if (!fs.existsSync(resolvedTargetDir)) {
      fs.mkdirSync(resolvedTargetDir, { recursive: true });
    }

    const { project, timeline: originalTimeline } = getActiveSession();
    const jobs = [];
    const falhas = [];

    for (let i = 0; i < timelineNames.length; i++) {
      const tlName = timelineNames[i];
      const tl = findTimelineByName(project, tlName);
      if (!tl) {
        falhas.push({ timelineName: tlName, error: 'Timeline não encontrada no projeto atual.' });
        continue;
      }

      if (typeof project.SetCurrentTimeline === 'function') {
        project.SetCurrentTimeline(tl);
      }

      if (presetName && typeof project.LoadRenderPreset === 'function') {
        const presetOk = project.LoadRenderPreset(presetName);
        if (!presetOk) {
          falhas.push({
            timelineName: tlName,
            error: 'Não foi possível carregar o preset de render "' + presetName + '".'
          });
          continue;
        }
      }

      const safeCustomName = sanitizePathSegment(tlName, 'CORTE_' + (i + 1), 72);
      const renderSettings = {
        TargetDir: resolvedTargetDir,
        CustomName: safeCustomName
      };

      // Se a timeline foi duplicada de uma master com clipes contínuos (multicam/áudio longo)
      // que ultrapassam as bordas do corte, limita o render ao MarkIn/MarkOut exato do corte.
      const hint = getCorteRangeHint(tlName);
      if (hint && Number.isFinite(hint.startFrame) && Number.isFinite(hint.endFrame)) {
        const tlStart = typeof tl.GetStartFrame === 'function' ? Number(tl.GetStartFrame()) : hint.startFrame;
        const tlEnd = typeof tl.GetEndFrame === 'function' ? Number(tl.GetEndFrame()) : hint.endFrame;
        const cutSpan = hint.endFrame - hint.startFrame;
        const tlSpan = tlEnd - tlStart;
        if (tlSpan > cutSpan + 12 && hint.startFrame >= tlStart && hint.endFrame <= tlEnd) {
          renderSettings.SelectAllFrames = false;
          renderSettings.MarkIn = Math.round(hint.startFrame);
          renderSettings.MarkOut = Math.round(hint.endFrame);
        }
      }

      if (typeof project.SetRenderSettings === 'function') {
        project.SetRenderSettings(renderSettings);
      }

      const jobId = typeof project.AddRenderJob === 'function' ? project.AddRenderJob() : '';
      if (jobId) {
        jobs.push({
          timelineName: tlName,
          customName: safeCustomName,
          jobId: String(jobId)
        });
      } else {
        falhas.push({
          timelineName: tlName,
          error: 'O DaVinci Resolve não retornou um Job ID ao adicionar à fila do Deliver.'
        });
      }
    }

    // Restaura timeline original
    try {
      if (originalTimeline && typeof project.SetCurrentTimeline === 'function') {
        project.SetCurrentTimeline(originalTimeline);
      }
    } catch (_restoreErr) {
      // Ignora
    }

    return {
      ok: true,
      jobsAdicionados: jobs.length,
      totalSolicitado: timelineNames.length,
      targetDir: resolvedTargetDir,
      presetName: presetName,
      jobs: jobs,
      falhas: falhas,
      mensagem:
        jobs.length +
        ' job(s) adicionado(s) à fila do Deliver em ' +
        resolvedTargetDir +
        '!'
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

/* ============================================================================
 * ABA 5: MACROS & MOTION (TRANSICOES MOTION BLUR + SPEED RAMP FUSION)
 * ============================================================================ */

function clampMacroNumber(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function fmtLuaNum(n, decimals) {
  const d = typeof decimals === 'number' ? decimals : 4;
  const fixed = Number(n).toFixed(d);
  return fixed.replace(/\.?0+$/, '') || '0';
}

/**
 * Resolve a pasta nativa de transições Edit Page do DaVinci Resolve no Windows:
 * %APPDATA%\Blackmagic Design\DaVinci Resolve\Support\Fusion\Templates\Edit\Transitions\LancaAI\
 */
function getDaVinciTransitionsMacroDir() {
  if (process.platform === 'win32') {
    const appData =
      process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(
      appData,
      'Blackmagic Design',
      'DaVinci Resolve',
      'Support',
      'Fusion',
      'Templates',
      'Edit',
      'Transitions',
      'LancaAI'
    );
  }
  if (process.platform === 'darwin') {
    return path.join(
      os.homedir(),
      'Library',
      'Application Support',
      'Blackmagic Design',
      'DaVinci Resolve',
      'Fusion',
      'Templates',
      'Edit',
      'Transitions',
      'LancaAI'
    );
  }
  return path.join(
    os.homedir(),
    '.local',
    'share',
    'DaVinciResolve',
    'Fusion',
    'Templates',
    'Edit',
    'Transitions',
    'LancaAI'
  );
}

/**
 * Gera uma macro .setting 100% válida em Fusion Lua para Edit Page Transitions:
 * - Leve na VRAM (apenas TransformOut + TransformIn + Dissolve1)
 * - Edges = 3 (Mirror) em ambos os Transform para nunca aparecer tarja preta
 * - MotionBlur = 1 real com Quality e ShutterAngle personalizáveis (e expostos no Inspector)
 * - Independente da duração da transição na timeline via tempo normalizado [RenderStart..RenderEnd]
 */
function buildFusionTransitionSettingLua(spec, params) {
  const macroId = spec.id;
  const zoomIntensity = clampMacroNumber(params.zoomIntensity, 1.2, 3.5, 2.0);
  const blurQuality = Math.round(clampMacroNumber(params.blurQuality, 2, 10, 6));
  const shutterAngle = Math.round(clampMacroNumber(params.shutterAngle, 60, 360, 240));

  const zStr = fmtLuaNum(zoomIntensity, 3);
  const invZStr = fmtLuaNum(1 / zoomIntensity, 4);
  const tNorm =
    '((time - comp.RenderStart) / math.max(1, comp.RenderEnd - comp.RenderStart))';
  const p1 = 'math.min(1, math.max(0, ' + tNorm + ' * 2))';
  const p2 = 'math.min(1, math.max(0, (' + tNorm + ' - 0.5) * 2))';

  // Dissolve centrado no pico do motion blur (0.44 -> 0.56)
  const mixExpr =
    'math.min(1, math.max(0, (' + tNorm + ' - 0.44) / 0.12))';

  let outExtraInputs = '';
  let inExtraInputs = '';

  if (spec.kind === 'zoom_in') {
    const outSizeExpr =
      '1 + (' + zStr + ' - 1) * math.pow(' + p1 + ', 3)';
    const inSizeExpr =
      '1 - (1 - ' + invZStr + ') * math.pow(1 - ' + p2 + ', 3)';
    outExtraInputs = `\t\t\t\t\t\tSize = Input {\n\t\t\t\t\t\t\tValue = 1,\n\t\t\t\t\t\t\tExpression = "${outSizeExpr}",\n\t\t\t\t\t\t},`;
    inExtraInputs = `\t\t\t\t\t\tSize = Input {\n\t\t\t\t\t\t\tValue = 1,\n\t\t\t\t\t\t\tExpression = "${inSizeExpr}",\n\t\t\t\t\t\t},`;
  } else if (spec.kind === 'zoom_out') {
    const outSizeExpr =
      '1 - (1 - ' + invZStr + ') * math.pow(' + p1 + ', 3)';
    const inSizeExpr =
      '1 + (' + zStr + ' - 1) * math.pow(1 - ' + p2 + ', 3)';
    outExtraInputs = `\t\t\t\t\t\tSize = Input {\n\t\t\t\t\t\t\tValue = 1,\n\t\t\t\t\t\t\tExpression = "${outSizeExpr}",\n\t\t\t\t\t\t},`;
    inExtraInputs = `\t\t\t\t\t\tSize = Input {\n\t\t\t\t\t\t\tValue = 1,\n\t\t\t\t\t\t\tExpression = "${inSizeExpr}",\n\t\t\t\t\t\t},`;
  } else {
    // Fast Swipe (Left / Right / Up / Down) com leve punch de escala proporcional ao zoomIntensity
    const dx = spec.dx || 0;
    const dy = spec.dy || 0;
    const travel = fmtLuaNum(0.85 + (zoomIntensity - 1.2) * 0.15, 3);
    const punch = fmtLuaNum(Math.min(0.18, (zoomIntensity - 1.0) * 0.06), 3);

    const outX = dx !== 0 ? `0.5 + (${dx > 0 ? '' : '-'}${travel}) * math.pow(${p1}, 3)` : '0.5';
    const outY = dy !== 0 ? `0.5 + (${dy > 0 ? '' : '-'}${travel}) * math.pow(${p1}, 3)` : '0.5';
    const inX = dx !== 0 ? `0.5 + (${dx > 0 ? '-' : ''}${travel}) * math.pow(1 - ${p2}, 3)` : '0.5';
    const inY = dy !== 0 ? `0.5 + (${dy > 0 ? '-' : ''}${travel}) * math.pow(1 - ${p2}, 3)` : '0.5';

    const outSizeExpr = `1 + ${punch} * math.pow(${p1}, 2)`;
    const inSizeExpr = `1 + ${punch} * math.pow(1 - ${p2}, 2)`;

    outExtraInputs = [
      `\t\t\t\t\t\tCenter = Input {`,
      `\t\t\t\t\t\t\tValue = { 0.5, 0.5 },`,
      `\t\t\t\t\t\t\tExpression = "Point(${outX}, ${outY})",`,
      `\t\t\t\t\t\t},`,
      `\t\t\t\t\t\tSize = Input {`,
      `\t\t\t\t\t\t\tValue = 1,`,
      `\t\t\t\t\t\t\tExpression = "${outSizeExpr}",`,
      `\t\t\t\t\t\t},`
    ].join('\n');

    inExtraInputs = [
      `\t\t\t\t\t\tCenter = Input {`,
      `\t\t\t\t\t\t\tValue = { 0.5, 0.5 },`,
      `\t\t\t\t\t\t\tExpression = "Point(${inX}, ${inY})",`,
      `\t\t\t\t\t\t},`,
      `\t\t\t\t\t\tSize = Input {`,
      `\t\t\t\t\t\t\tValue = 1,`,
      `\t\t\t\t\t\t\tExpression = "${inSizeExpr}",`,
      `\t\t\t\t\t\t},`
    ].join('\n');
  }

  return [
    '{',
    '\tTools = ordered() {',
    `\t\t${macroId} = MacroOperator {`,
    '\t\t\tCtrlWZoom = false,',
    '\t\t\tInputs = ordered() {',
    '\t\t\t\tInput1 = InstanceInput {',
    '\t\t\t\t\tSourceOp = "TransformOut",',
    '\t\t\t\t\tSource = "Input",',
    '\t\t\t\t\tName = "Background",',
    '\t\t\t\t},',
    '\t\t\t\tInput2 = InstanceInput {',
    '\t\t\t\t\tSourceOp = "TransformIn",',
    '\t\t\t\t\tSource = "Input",',
    '\t\t\t\t\tName = "Foreground",',
    '\t\t\t\t},',
    '\t\t\t\tInput3 = InstanceInput {',
    '\t\t\t\t\tSourceOp = "TransformOut",',
    '\t\t\t\t\tSource = "MotionBlur",',
    '\t\t\t\t\tName = "Motion Blur",',
    '\t\t\t\t\tDefault = 1,',
    '\t\t\t\t},',
    '\t\t\t\tInput4 = InstanceInput {',
    '\t\t\t\t\tSourceOp = "TransformOut",',
    '\t\t\t\t\tSource = "Quality",',
    '\t\t\t\t\tName = "Blur Quality",',
    `\t\t\t\t\tDefault = ${blurQuality},`,
    '\t\t\t\t},',
    '\t\t\t\tInput5 = InstanceInput {',
    '\t\t\t\t\tSourceOp = "TransformOut",',
    '\t\t\t\t\tSource = "ShutterAngle",',
    '\t\t\t\t\tName = "Shutter Angle",',
    `\t\t\t\t\tDefault = ${shutterAngle},`,
    '\t\t\t\t},',
    '\t\t\t},',
    '\t\t\tOutputs = {',
    '\t\t\t\tMainOutput1 = InstanceOutput {',
    '\t\t\t\t\tSourceOp = "Dissolve1",',
    '\t\t\t\t\tSource = "Output",',
    '\t\t\t\t},',
    '\t\t\t},',
    '\t\t\tViewInfo = GroupInfo { Pos = { 0, 0 } },',
    '\t\t\tTools = ordered() {',
    '\t\t\t\tTransformOut = Transform {',
    '\t\t\t\t\tCtrlWShown = false,',
    '\t\t\t\t\tInputs = {',
    '\t\t\t\t\t\tMotionBlur = Input { Value = 1, },',
    `\t\t\t\t\t\tQuality = Input { Value = ${blurQuality}, },`,
    `\t\t\t\t\t\tShutterAngle = Input { Value = ${shutterAngle}, },`,
    '\t\t\t\t\t\tEdges = Input { Value = 3, }, -- Mirror (sem tarjas pretas)',
    outExtraInputs,
    '\t\t\t\t\t},',
    '\t\t\t\t\tViewInfo = OperatorInfo { Pos = { -110, -40 } },',
    '\t\t\t\t},',
    '\t\t\t\tTransformIn = Transform {',
    '\t\t\t\t\tCtrlWShown = false,',
    '\t\t\t\t\tInputs = {',
    '\t\t\t\t\t\tMotionBlur = Input {',
    '\t\t\t\t\t\t\tValue = 1,',
    '\t\t\t\t\t\t\tExpression = "TransformOut.MotionBlur",',
    '\t\t\t\t\t\t},',
    '\t\t\t\t\t\tQuality = Input {',
    `\t\t\t\t\t\t\tValue = ${blurQuality},`,
    '\t\t\t\t\t\t\tExpression = "TransformOut.Quality",',
    '\t\t\t\t\t\t},',
    '\t\t\t\t\t\tShutterAngle = Input {',
    `\t\t\t\t\t\t\tValue = ${shutterAngle},`,
    '\t\t\t\t\t\t\tExpression = "TransformOut.ShutterAngle",',
    '\t\t\t\t\t\t},',
    '\t\t\t\t\t\tEdges = Input { Value = 3, }, -- Mirror (sem tarjas pretas)',
    inExtraInputs,
    '\t\t\t\t\t},',
    '\t\t\t\t\tViewInfo = OperatorInfo { Pos = { -110, 40 } },',
    '\t\t\t\t},',
    '\t\t\t\tDissolve1 = Dissolve {',
    '\t\t\t\t\tTransitions = {',
    '\t\t\t\t\t\t[0] = "DFTDissolve",',
    '\t\t\t\t\t},',
    '\t\t\t\t\tCtrlWShown = false,',
    '\t\t\t\t\tInputs = {',
    '\t\t\t\t\t\tMix = Input {',
    '\t\t\t\t\t\t\tValue = 0,',
    `\t\t\t\t\t\t\tExpression = "${mixExpr}",`,
    '\t\t\t\t\t\t},',
    '\t\t\t\t\t\tBackground = Input {',
    '\t\t\t\t\t\t\tSourceOp = "TransformOut",',
    '\t\t\t\t\t\t\tSource = "Output",',
    '\t\t\t\t\t\t},',
    '\t\t\t\t\t\tForeground = Input {',
    '\t\t\t\t\t\t\tSourceOp = "TransformIn",',
    '\t\t\t\t\t\t\tSource = "Output",',
    '\t\t\t\t\t\t},',
    '\t\t\t\t\t},',
    '\t\t\t\t\tViewInfo = OperatorInfo { Pos = { 110, 0 } },',
    '\t\t\t\t},',
    '\t\t\t},',
    '\t\t},',
    '\t},',
    `\tActiveTool = "${macroId}"`,
    '}',
    ''
  ].join('\n');
}

const LANCA_TRANSITION_SPECS = [
  { id: 'Lanca_Zoom_In', file: 'Lanca_Zoom_In.setting', label: 'Zoom In', kind: 'zoom_in' },
  { id: 'Lanca_Zoom_Out', file: 'Lanca_Zoom_Out.setting', label: 'Zoom Out', kind: 'zoom_out' },
  { id: 'Lanca_Fast_Swipe_Left', file: 'Lanca_Fast_Swipe_Left.setting', label: 'Fast Swipe Esquerda', kind: 'swipe', dx: -1, dy: 0 },
  { id: 'Lanca_Fast_Swipe_Right', file: 'Lanca_Fast_Swipe_Right.setting', label: 'Fast Swipe Direita', kind: 'swipe', dx: 1, dy: 0 },
  { id: 'Lanca_Fast_Swipe_Up', file: 'Lanca_Fast_Swipe_Up.setting', label: 'Fast Swipe Cima', kind: 'swipe', dx: 0, dy: 1 },
  { id: 'Lanca_Fast_Swipe_Down', file: 'Lanca_Fast_Swipe_Down.setting', label: 'Fast Swipe Baixo', kind: 'swipe', dx: 0, dy: -1 }
];

/**
 * 1) "macros-instalar-transicoes"
 * Gera e grava as 6 macros .setting na pasta nativa de transições do DaVinci Resolve.
 */
ipcMain.handle('macros-instalar-transicoes', async function (_event, payload) {
  try {
    const p = payload && typeof payload === 'object' ? payload : {};
    const params = {
      zoomIntensity: clampMacroNumber(p.zoomIntensity, 1.2, 3.5, 2.0),
      blurQuality: Math.round(clampMacroNumber(p.blurQuality, 2, 10, 6)),
      shutterAngle: Math.round(clampMacroNumber(p.shutterAngle, 60, 360, 240))
    };

    const targetDir = getDaVinciTransitionsMacroDir();
    await fs.promises.mkdir(targetDir, { recursive: true });

    const arquivos = [];
    for (let i = 0; i < LANCA_TRANSITION_SPECS.length; i++) {
      const spec = LANCA_TRANSITION_SPECS[i];
      const luaContent = buildFusionTransitionSettingLua(spec, params);
      const fullPath = path.join(targetDir, spec.file);
      await fs.promises.writeFile(fullPath, luaContent, 'utf8');
      arquivos.push({
        id: spec.id,
        file: spec.file,
        label: spec.label,
        path: fullPath
      });
    }

    return {
      ok: true,
      targetDir: targetDir,
      installedCount: arquivos.length,
      params: params,
      arquivos: arquivos,
      mensagem:
        arquivos.length +
        ' transições Motion Blur instaladas! Reinicie o DaVinci Resolve uma vez para vê-las em Efeitos → Transições de Vídeo → Lança AI.'
    };
  } catch (err) {
    return {
      ok: false,
      error:
        'Falha ao gravar transições .setting: ' +
        (err && err.message ? err.message : String(err))
    };
  }
});

/**
 * Extrai o range de frames real (startFrame, endFrame) do .comp exportado do DaVinci Resolve,
 * garantindo que os keyframes de TimeStretcher nunca saiam dos limites reais do clipe.
 */
function extractCompFrameRange(compText, fallbackDurationFrames) {
  const fallbackSpan = Math.max(6, Math.round(Number(fallbackDurationFrames) || 120) - 1);
  if (typeof compText === 'string' && compText) {
    const globalMatch = compText.match(/\bGlobalRange\s*=\s*\{\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\}/);
    if (globalMatch) {
      const s = Math.round(Number(globalMatch[1]));
      const e = Math.round(Number(globalMatch[2]));
      if (Number.isFinite(s) && Number.isFinite(e) && e - s >= 4) {
        return { startFrame: s, endFrame: e };
      }
    }
    const renderMatch = compText.match(/\bRenderRange\s*=\s*\{\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\}/);
    if (renderMatch) {
      const s = Math.round(Number(renderMatch[1]));
      const e = Math.round(Number(renderMatch[2]));
      if (Number.isFinite(s) && Number.isFinite(e) && e - s >= 4) {
        return { startFrame: s, endFrame: e };
      }
    }
  }
  return { startFrame: 0, endFrame: fallbackSpan };
}

/**
 * Calcula os keyframes Bezier (monotônicos, sem overshoot/frame negativo) para o TimeStretcher
 * a partir do preset escolhido, speedIn, speedOut, easing (0..100) e duração real do clipe.
 */
function computeSpeedRampKeyframes(startFrame, endFrame, opts) {
  const s = Math.round(Number(startFrame) || 0);
  const e = Math.max(s + 6, Math.round(Number(endFrame) || s + 100));
  const D = e - s;

  const preset = String((opts && opts.preset) || 'fast_slow_fast').trim();
  const speedIn = clampMacroNumber(opts && opts.speedIn, 0.25, 5.0, 2.5);
  const speedOut = clampMacroNumber(opts && opts.speedOut, 0.25, 5.0, 2.5);
  const easing = clampMacroNumber(opts && opts.easing, 0, 100, 70);
  const easeNorm = easing / 100;

  let normPts = [];

  if (preset === 'fast_in') {
    const w1 = Math.max(1.0, speedIn);
    const w2 = Math.min(0.75, Math.max(0.2, 1.0 / Math.max(1.0, speedOut * 0.55 + 0.45)));
    const a1 = 0.30 * w1;
    const a2 = 0.70 * w2;
    const v1 = a1 / (a1 + a2);
    normPts = [
      { u: 0, v: 0 },
      { u: 0.30, v: v1 },
      { u: 1, v: 1 }
    ];
  } else if (preset === 'fast_out') {
    const w1 = Math.min(0.75, Math.max(0.2, 1.0 / Math.max(1.0, speedIn * 0.55 + 0.45)));
    const w2 = Math.max(1.0, speedOut);
    const a1 = 0.70 * w1;
    const a2 = 0.30 * w2;
    const v1 = a1 / (a1 + a2);
    normPts = [
      { u: 0, v: 0 },
      { u: 0.70, v: v1 },
      { u: 1, v: 1 }
    ];
  } else if (preset === 'slow_pulse') {
    const w1 = Math.max(0.75, speedIn * 0.65);
    const wMid = 0.20;
    const w3 = Math.max(0.75, speedOut * 0.65);
    const a1 = 0.32 * w1;
    const a2 = 0.36 * wMid;
    const a3 = 0.32 * w3;
    const total = a1 + a2 + a3;
    normPts = [
      { u: 0, v: 0 },
      { u: 0.32, v: a1 / total },
      { u: 0.68, v: (a1 + a2) / total },
      { u: 1, v: 1 }
    ];
  } else {
    // fast_slow_fast (padrão)
    const w1 = Math.max(0.8, speedIn);
    const wMid = 0.30;
    const w3 = Math.max(0.8, speedOut);
    const a1 = 0.22 * w1;
    const a2 = 0.56 * wMid;
    const a3 = 0.22 * w3;
    const total = a1 + a2 + a3;
    normPts = [
      { u: 0, v: 0 },
      { u: 0.22, v: a1 / total },
      { u: 0.78, v: (a1 + a2) / total },
      { u: 1, v: 1 }
    ];
  }

  // Converte para frames inteiros garantindo estrita monotonicidade
  const pts = normPts.map(function (pt, idx) {
    let t = Math.round(s + pt.u * D);
    let y = Number((s + pt.v * D).toFixed(2));
    if (idx === 0) {
      t = s;
      y = s;
    } else if (idx === normPts.length - 1) {
      t = e;
      y = e;
    }
    return { t: t, y: y };
  });

  // Garante tempos únicos em clipes muito curtos
  for (let i = 1; i < pts.length - 1; i++) {
    if (pts[i].t <= pts[i - 1].t) pts[i].t = pts[i - 1].t + 1;
    if (pts[i].t >= pts[pts.length - 1].t) pts[i].t = pts[pts.length - 1].t - 1;
  }

  // Calcula handles Bezier monotônicos (Fritsch-Carlson) escalados por easing
  const handleFrac = 0.10 + easeNorm * 0.28;
  const keyframes = pts.map(function (pt, i) {
    const prev = i > 0 ? pts[i - 1] : null;
    const next = i < pts.length - 1 ? pts[i + 1] : null;
    const mL = prev ? (pt.y - prev.y) / Math.max(1, pt.t - prev.t) : null;
    const mR = next ? (next.y - pt.y) / Math.max(1, next.t - pt.t) : null;

    let mHarm = 0;
    if (mL !== null && mR !== null) {
      mHarm = mL > 0 && mR > 0 ? (2 * mL * mR) / (mL + mR) : (mL + mR) / 2;
    } else if (mR !== null) {
      mHarm = mR;
    } else if (mL !== null) {
      mHarm = mL;
    }

    const kf = {
      frame: pt.t,
      value: pt.y,
      lh: null,
      rh: null
    };

    if (prev) {
      const dtL = Math.max(1, pt.t - prev.t);
      const dyL = Math.max(0, pt.y - prev.y);
      const slopeL = mL + (mHarm - mL) * easeNorm;
      const hx = -(dtL * handleFrac);
      const hy = -Math.min(dyL * 0.92, Math.max(0, dtL * handleFrac * slopeL));
      kf.lh = [Number(hx.toFixed(2)), Number(hy.toFixed(2))];
    }

    if (next) {
      const dtR = Math.max(1, next.t - pt.t);
      const dyR = Math.max(0, next.y - pt.y);
      const slopeR = mR + (mHarm - mR) * easeNorm;
      const hx = dtR * handleFrac;
      const hy = Math.min(dyR * 0.92, Math.max(0, dtR * handleFrac * slopeR));
      kf.rh = [Number(hx.toFixed(2)), Number(hy.toFixed(2))];
    }

    return kf;
  });

  return keyframes;
}

/**
 * Monta os blocos Lua dos nós LancaSR_OpticalFlow + LancaSR_TimeStretcher + LancaSR_SourceTime (BezierSpline).
 */
function buildSpeedRampCompToolBlocks(keyframes, upstreamOp, upstreamSource, baseX, baseY) {
  const bx = Number.isFinite(baseX) ? baseX : 220;
  const by = Number.isFinite(baseY) ? baseY : 49.5;
  const upOp = upstreamOp || 'MediaIn1';
  const upSrc = upstreamSource || 'Output';

  const kfLines = keyframes.map(function (kf, idx) {
    const parts = [fmtLuaNum(kf.value, 2)];
    if (kf.lh) {
      parts.push(`LH = { ${fmtLuaNum(kf.lh[0], 2)}, ${fmtLuaNum(kf.lh[1], 2)} }`);
    }
    if (kf.rh) {
      parts.push(`RH = { ${fmtLuaNum(kf.rh[0], 2)}, ${fmtLuaNum(kf.rh[1], 2)} }`);
    }
    if (idx === 0) {
      parts.push('Flags = { Linear = false }');
    }
    return `\t\t\t\t[${kf.frame}] = { ${parts.join(', ')} },`;
  });

  return [
    `\t\tLancaSR_OpticalFlow = Dimension.OpticalFlow {`,
    `\t\t\tInputs = {`,
    `\t\t\t\tMethod = Input { Value = FuID { "Simple" }, },`,
    `\t\t\t\tInput = Input {`,
    `\t\t\t\t\tSourceOp = "${upOp}",`,
    `\t\t\t\t\tSource = "${upSrc}",`,
    `\t\t\t\t},`,
    `\t\t\t},`,
    `\t\t\tViewInfo = OperatorInfo { Pos = { ${bx}, ${by} } },`,
    `\t\t},`,
    `\t\tLancaSR_TimeStretcher = TimeStretcher {`,
    `\t\t\tInputs = {`,
    `\t\t\t\tSourceTime = Input {`,
    `\t\t\t\t\tSourceOp = "LancaSR_SourceTime",`,
    `\t\t\t\t\tSource = "Value",`,
    `\t\t\t\t},`,
    `\t\t\t\tInterpolateBetweenFrames = Input { Value = 2, },`,
    `\t\t\t\tSampleSpread = Input { Disabled = true, },`,
    `\t\t\t\tInput = Input {`,
    `\t\t\t\t\tSourceOp = "LancaSR_OpticalFlow",`,
    `\t\t\t\t\tSource = "Output",`,
    `\t\t\t\t},`,
    `\t\t\t},`,
    `\t\t\tViewInfo = OperatorInfo { Pos = { ${bx + 140}, ${by} } },`,
    `\t\t},`,
    `\t\tLancaSR_SourceTime = BezierSpline {`,
    `\t\t\tSplineColor = { Red = 233, Green = 217, Blue = 243 },`,
    `\t\t\tCtrlWZoom = false,`,
    `\t\t\tNameSet = true,`,
    `\t\t\tKeyFrames = {`,
    kfLines.join('\n'),
    `\t\t\t}`,
    `\t\t},`
  ].join('\n');
}

/**
 * Injeta os nós LancaSR_* no bloco Tools de um .comp exportado preservando MediaIn1,
 * LancaMist_* e quaisquer outros nós do usuário.
 */
function patchFusionCompWithSpeedRamp(compText, srOpts, fallbackDurationFrames) {
  const toolsMatch = compText.match(/\bTools\s*=\s*(?:ordered\s*\(\s*\)\s*)?\{/);
  if (!toolsMatch) {
    throw new Error('Arquivo .comp exportado não contém o bloco Tools.');
  }

  const toolsOpen = toolsMatch.index + toolsMatch[0].length - 1;
  const toolsClose = findMatchingLuaBrace(compText, toolsOpen);
  if (toolsClose === -1) {
    throw new Error('Bloco Tools malformado no arquivo .comp exportado.');
  }

  const tools = parseTopLevelLuaEntries(compText, toolsOpen, toolsClose);
  const mediaOut = tools.find(function (t) {
    return t.name === 'MediaOut1';
  });
  if (!mediaOut) {
    throw new Error('MediaOut1 não encontrado no arquivo .comp exportado do clipe.');
  }

  const mediaIn = tools.find(function (t) {
    return t.name === 'MediaIn1';
  });
  const oldOpticalFlow = tools.find(function (t) {
    return t.name === 'LancaSR_OpticalFlow';
  });

  let upstream = null;
  const moConn = extractToolInputConnection(mediaOut.raw);
  if (moConn && moConn.sourceOp && !moConn.sourceOp.startsWith('LancaSR_')) {
    upstream = moConn;
  } else if (oldOpticalFlow) {
    const oldConn = extractToolInputConnection(oldOpticalFlow.raw);
    if (oldConn && oldConn.sourceOp && !oldConn.sourceOp.startsWith('LancaSR_')) {
      upstream = oldConn;
    }
  }
  if (!upstream) {
    upstream = {
      sourceOp: mediaIn ? 'MediaIn1' : (moConn ? moConn.sourceOp : 'MediaIn1'),
      source: 'Output'
    };
  }

  let baseX = 220;
  let baseY = 49.5;
  const anchorNode = tools.find(function (t) { return t.name === upstream.sourceOp; }) || mediaIn;
  if (anchorNode) {
    const posMatch = anchorNode.raw.match(/Pos\s*=\s*\{\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\}/);
    if (posMatch) {
      baseX = Number(posMatch[1]) + 150;
      baseY = Number(posMatch[2]);
    }
  }

  const keptBlocks = [];
  for (let i = 0; i < tools.length; i++) {
    const t = tools[i];
    if (t.name.startsWith('LancaSR_') || t.name === 'MediaOut1') continue;
    let cleanRaw = t.raw.trim();
    if (!cleanRaw.endsWith(',')) cleanRaw += ',';
    keptBlocks.push('\t\t' + cleanRaw);
  }

  const range = extractCompFrameRange(compText, fallbackDurationFrames);
  const keyframes = computeSpeedRampKeyframes(range.startFrame, range.endFrame, srOpts);
  const srBlocks = buildSpeedRampCompToolBlocks(
    keyframes,
    upstream.sourceOp,
    upstream.source,
    baseX,
    baseY
  );

  let patchedMediaOut = rewireMediaOutText(
    mediaOut.raw,
    baseX + 300,
    baseY,
    'LancaSR_TimeStretcher',
    'Output'
  ).trim();
  if (!patchedMediaOut.endsWith(',')) patchedMediaOut += ',';

  const newToolsInner =
    '\n' +
    (keptBlocks.length ? keptBlocks.join('\n') + '\n' : '') +
    srBlocks +
    '\n\t\t' +
    patchedMediaOut +
    '\n\t';

  return {
    patchedText: compText.slice(0, toolsOpen + 1) + newToolsInner + compText.slice(toolsClose),
    range: range,
    keyframes: keyframes
  };
}

/**
 * Remove todos os nós LancaSR_* do .comp exportado e religa MediaOut1 à entrada anterior.
 */
function stripSpeedRampFromCompText(compText) {
  const toolsMatch = compText.match(/\bTools\s*=\s*(?:ordered\s*\(\s*\)\s*)?\{/);
  if (!toolsMatch) {
    return { hadSpeedRamp: false, onlySpeedRampComp: false, cleanedCompText: compText };
  }

  const toolsOpen = toolsMatch.index + toolsMatch[0].length - 1;
  const toolsClose = findMatchingLuaBrace(compText, toolsOpen);
  if (toolsClose === -1) {
    return { hadSpeedRamp: false, onlySpeedRampComp: false, cleanedCompText: compText };
  }

  const tools = parseTopLevelLuaEntries(compText, toolsOpen, toolsClose);
  const srTools = tools.filter(function (t) {
    return t.name.startsWith('LancaSR_');
  });
  if (srTools.length === 0) {
    return { hadSpeedRamp: false, onlySpeedRampComp: false, cleanedCompText: compText };
  }

  const otherUserTools = tools.filter(function (t) {
    return t.name !== 'MediaIn1' && t.name !== 'MediaOut1' && !t.name.startsWith('LancaSR_');
  });

  const mediaOut = tools.find(function (t) {
    return t.name === 'MediaOut1';
  });
  const oldOpticalFlow = tools.find(function (t) {
    return t.name === 'LancaSR_OpticalFlow';
  });

  let upstream = null;
  if (oldOpticalFlow) {
    const oldConn = extractToolInputConnection(oldOpticalFlow.raw);
    if (oldConn && oldConn.sourceOp && !oldConn.sourceOp.startsWith('LancaSR_')) {
      upstream = oldConn;
    }
  }
  if (!upstream) {
    upstream = { sourceOp: 'MediaIn1', source: 'Output' };
  }

  const keptBlocks = [];
  for (let i = 0; i < tools.length; i++) {
    const t = tools[i];
    if (t.name.startsWith('LancaSR_') || t.name === 'MediaOut1') continue;
    let cleanRaw = t.raw.trim();
    if (!cleanRaw.endsWith(',')) cleanRaw += ',';
    keptBlocks.push('\t\t' + cleanRaw);
  }

  if (mediaOut) {
    let rewiredOut = rewireMediaOutText(
      mediaOut.raw,
      NaN,
      NaN,
      upstream.sourceOp,
      upstream.source
    ).trim();
    if (!rewiredOut.endsWith(',')) rewiredOut += ',';
    keptBlocks.push('\t\t' + rewiredOut);
  }

  const newToolsInner = '\n' + keptBlocks.join('\n') + '\n\t';
  const cleanedCompText =
    compText.slice(0, toolsOpen + 1) + newToolsInner + compText.slice(toolsClose);

  return {
    hadSpeedRamp: true,
    onlySpeedRampComp: otherUserTools.length === 0,
    cleanedCompText: cleanedCompText
  };
}

/**
 * Executa o round-trip estável .comp (ExportFusionComp -> patch Lua -> ImportFusionComp)
 * para aplicar ou remover Speed Ramp no clipe atual sem travar a VRAM.
 */
async function runSpeedRampCompRoundTrip(res, clip, srOpts, isRemove) {
  if (!clip) {
    return { ok: false, error: 'Nenhum clipe selecionado sob a agulha na timeline.' };
  }
  if (typeof clip.ExportFusionComp !== 'function' || typeof clip.ImportFusionComp !== 'function') {
    return {
      ok: false,
      error: 'A API ExportFusionComp/ImportFusionComp não está disponível neste clipe.'
    };
  }

  const paginaAnterior =
    typeof res.GetCurrentPage === 'function' ? String(res.GetCurrentPage() || 'edit') : 'edit';
  let switchedPage = false;

  const stamp = Date.now() + '_' + Math.floor(Math.random() * 10000);
  const exportedPath = path.normalize(path.join(os.tmpdir(), 'lanca_sr_export_' + stamp + '.comp'));
  const patchedPath = path.normalize(path.join(os.tmpdir(), 'lanca_sr_patched_' + stamp + '.comp'));

  const getNames = function () {
    try {
      const list = typeof clip.GetFusionCompNameList === 'function' ? clip.GetFusionCompNameList() : [];
      return Array.isArray(list) ? list.filter(Boolean) : [];
    } catch (_e) {
      return [];
    }
  };
  const getCount = function () {
    try {
      if (typeof clip.GetFusionCompCount === 'function') {
        return Number(clip.GetFusionCompCount()) || 0;
      }
    } catch (_e) {
      // Fallback
    }
    return getNames().length;
  };

  try {
    const initialNames = getNames();
    let count = getCount();

    if (isRemove) {
      if (count === 0) {
        return {
          ok: true,
          removed: false,
          mensagem: 'Este clipe não possui Speed Ramp aplicado no Fusion.'
        };
      }

      const srIdx = initialNames.indexOf('LancaAI_SpeedRamp');
      const targetIdx = srIdx >= 0 ? srIdx + 1 : count;
      const targetName = srIdx >= 0 ? 'LancaAI_SpeedRamp' : (initialNames[targetIdx - 1] || '');

      let exported = false;
      try {
        exported = Boolean(clip.ExportFusionComp(exportedPath, targetIdx));
      } catch (_e) {
        exported = false;
      }

      if (!exported || !fs.existsSync(exportedPath)) {
        return {
          ok: false,
          error: 'Não foi possível exportar a composição Fusion do clipe para remover o Speed Ramp.'
        };
      }

      const compText = fs.readFileSync(exportedPath, 'utf8');
      const stripped = stripSpeedRampFromCompText(compText);
      if (!stripped.hadSpeedRamp) {
        return {
          ok: true,
          removed: false,
          mensagem: 'Nenhum nó de Speed Ramp (LancaSR_) foi encontrado neste clipe.'
        };
      }

      // Se a composição tinha apenas nós do Speed Ramp, deleta a composição limpa
      if (stripped.onlySpeedRampComp && targetName && typeof clip.DeleteFusionCompByName === 'function') {
        const deleted = Boolean(clip.DeleteFusionCompByName(targetName));
        if (deleted) {
          const remaining = getNames();
          if (remaining.length > 0 && typeof clip.LoadFusionCompByName === 'function') {
            try {
              clip.LoadFusionCompByName(remaining[remaining.length - 1]);
            } catch (_lErr) {
              // Ignora
            }
          }
          return {
            ok: true,
            removed: true,
            mensagem: 'Speed Ramp removido do clipe com sucesso!'
          };
        }
      }

      // Caso existam outros nós (ex.: LancaMist ou nós do usuário), reimporta sem LancaSR_*
      fs.writeFileSync(cleanedPathOrFallback(patchedPath), stripped.cleanedCompText, 'utf8');
      const beforeNames = getNames();
      const imported = clip.ImportFusionComp(patchedPath);
      await delayMs(200);
      const afterNames = getNames();
      const newName =
        afterNames.find(function (n) {
          return beforeNames.indexOf(n) === -1;
        }) || (afterNames.length > 0 ? afterNames[afterNames.length - 1] : '');

      if (imported || newName) {
        if (newName && typeof clip.LoadFusionCompByName === 'function') {
          try {
            clip.LoadFusionCompByName(newName);
          } catch (_lErr) {
            // Ignora
          }
        }
        if (targetName && targetName !== newName && typeof clip.DeleteFusionCompByName === 'function') {
          try {
            clip.DeleteFusionCompByName(targetName);
          } catch (_dErr) {
            // Ignora
          }
        }
        return {
          ok: true,
          removed: true,
          mensagem: 'Nós de Speed Ramp removidos mantendo os demais efeitos do Fusion intactos!'
        };
      }

      return {
        ok: false,
        error: 'Não foi possível reimportar a composição limpa após remover o Speed Ramp.'
      };
    }

    // MODO APLICAR: garante composição semente se o clipe ainda não tem Fusion comp
    let createdSeedComp = false;
    let seedCompName = '';
    if (count === 0) {
      if (typeof clip.AddFusionComp === 'function') {
        try {
          clip.AddFusionComp();
        } catch (_addErr) {
          // Segue para tentativa via OpenPage
        }
      }
      await delayMs(200);
      count = getCount();

      if (count === 0 && typeof res.OpenPage === 'function') {
        switchedPage = true;
        res.OpenPage('fusion');
        for (let i = 0; i < 6; i++) {
          await delayMs(350);
          count = getCount();
          if (count > 0) break;
        }
      }

      if (count > 0) {
        createdSeedComp = true;
        const afterSeedNames = getNames();
        seedCompName =
          afterSeedNames.find(function (n) {
            return initialNames.indexOf(n) === -1;
          }) || afterSeedNames[0] || '';
      }
    }

    if (count === 0) {
      return {
        ok: false,
        error: 'Não foi possível inicializar a composição Fusion no clipe selecionado.'
      };
    }

    const currentNames = getNames();
    let exportIdx = count;
    const existingSrIdx = currentNames.indexOf('LancaAI_SpeedRamp');
    if (existingSrIdx >= 0) {
      exportIdx = existingSrIdx + 1;
    }

    let compText = '';
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        if (fs.existsSync(exportedPath)) fs.unlinkSync(exportedPath);
      } catch (_rmErr) {
        // Ignora
      }

      const idxTry = attempt === 2 && exportIdx !== 1 ? 1 : exportIdx;
      let exported = false;
      try {
        exported = Boolean(clip.ExportFusionComp(exportedPath, idxTry));
      } catch (_expErr) {
        exported = false;
      }

      if (exported && fs.existsSync(exportedPath)) {
        const txt = fs.readFileSync(exportedPath, 'utf8');
        if (txt && txt.includes('MediaOut1') && txt.includes('Tools')) {
          compText = txt;
          break;
        }
      }

      if (attempt === 1 && typeof res.OpenPage === 'function') {
        switchedPage = true;
        res.OpenPage('fusion');
      }
      await delayMs(350);
    }

    if (!compText) {
      return {
        ok: false,
        error: 'ExportFusionComp não gerou um arquivo .comp válido com MediaIn1/MediaOut1.'
      };
    }

    let clipDuration = 0;
    try {
      if (typeof clip.GetDuration === 'function') {
        clipDuration = Number(clip.GetDuration()) || 0;
      }
      if (clipDuration <= 0 && typeof clip.GetEnd === 'function' && typeof clip.GetStart === 'function') {
        clipDuration = Math.max(0, Number(clip.GetEnd()) - Number(clip.GetStart()));
      }
    } catch (_durErr) {
      clipDuration = 0;
    }

    const patched = patchFusionCompWithSpeedRamp(compText, srOpts, clipDuration);
    fs.writeFileSync(patchedPath, patched.patchedText, 'utf8');

    const countBeforeImport = getCount();
    const namesBeforeImport = getNames();
    let importedComp = null;
    try {
      importedComp = clip.ImportFusionComp(patchedPath);
    } catch (impErr) {
      return {
        ok: false,
        error:
          'ImportFusionComp falhou: ' + (impErr && impErr.message ? impErr.message : String(impErr))
      };
    }

    await delayMs(250);
    const countAfterImport = getCount();
    const namesAfterImport = getNames();
    const newCompName =
      namesAfterImport.find(function (n) {
        return namesBeforeImport.indexOf(n) === -1;
      }) || (namesAfterImport.length > 0 ? namesAfterImport[namesAfterImport.length - 1] : '');

    if (!importedComp && !newCompName && countAfterImport <= countBeforeImport) {
      return {
        ok: false,
        error: 'ImportFusionComp não adicionou a composição de Speed Ramp ao clipe.'
      };
    }

    if (newCompName && typeof clip.LoadFusionCompByName === 'function') {
      try {
        clip.LoadFusionCompByName(newCompName);
      } catch (_lErr) {
        // Ignora
      }
    }

    if (
      createdSeedComp &&
      seedCompName &&
      seedCompName !== newCompName &&
      typeof clip.DeleteFusionCompByName === 'function'
    ) {
      try {
        clip.DeleteFusionCompByName(seedCompName);
      } catch (_dSeedErr) {
        // Ignora
      }
    }

    // Mantém nome limpo 'LancaAI_SpeedRamp' sem acumular cópias ao testar diferentes curvas
    if (newCompName && newCompName !== 'LancaAI_SpeedRamp') {
      if (
        namesBeforeImport.indexOf('LancaAI_SpeedRamp') !== -1 &&
        typeof clip.DeleteFusionCompByName === 'function'
      ) {
        try {
          clip.DeleteFusionCompByName('LancaAI_SpeedRamp');
        } catch (_dOldErr) {
          // Ignora
        }
      }
      if (typeof clip.RenameFusionCompByName === 'function') {
        try {
          const renamed = clip.RenameFusionCompByName(newCompName, 'LancaAI_SpeedRamp');
          if (renamed && typeof clip.LoadFusionCompByName === 'function') {
            clip.LoadFusionCompByName('LancaAI_SpeedRamp');
          }
        } catch (_renErr) {
          // Mantém nome importado
        }
      }
    }

    const clipName = typeof clip.GetName === 'function' ? String(clip.GetName() || 'Clipe atual') : 'Clipe atual';
    return {
      ok: true,
      clipName: clipName,
      preset: srOpts.preset,
      frameRange: patched.range,
      keyframeCount: patched.keyframes.length,
      mensagem:
        'Speed Ramp aplicado em "' +
        clipName +
        '" (' +
        (patched.range.endFrame - patched.range.startFrame + 1) +
        ' frames · ' +
        patched.keyframes.length +
        ' keyframes Bezier com OpticalFlow)!'
    };
  } catch (err) {
    return {
      ok: false,
      error:
        'Erro ao processar Speed Ramp no Fusion: ' +
        (err && err.message ? err.message : String(err))
    };
  } finally {
    try {
      if (fs.existsSync(exportedPath)) fs.unlinkSync(exportedPath);
    } catch (_e1) {
      // Ignora
    }
    try {
      if (fs.existsSync(patchedPath)) fs.unlinkSync(patchedPath);
    } catch (_e2) {
      // Ignora
    }
    try {
      if (switchedPage && typeof res.OpenPage === 'function' && paginaAnterior) {
        res.OpenPage(paginaAnterior);
      }
    } catch (_restoreErr) {
      // Ignora
    }
  }
}

function cleanedPathOrFallback(p) {
  return p;
}

/**
 * 2) "macros-aplicar-speed-ramp"
 * Aplica ou remove Speed Ramp (OpticalFlow + TimeStretcher + BezierSpline) via round-trip .comp no clipe atual.
 */
ipcMain.handle('macros-aplicar-speed-ramp', async function (_event, payload) {
  try {
    const p = payload && typeof payload === 'object' ? payload : {};
    const isRemove = Boolean(p.remove);
    const res = getResolve();
    if (!res) {
      return {
        ok: false,
        error: 'DaVinci Resolve não conectado. Abra o plugin a partir do DaVinci Resolve.'
      };
    }

    const pm = res.GetProjectManager && res.GetProjectManager();
    const project = pm && pm.GetCurrentProject && pm.GetCurrentProject();
    if (!project) {
      return { ok: false, error: 'Nenhum projeto aberto no DaVinci Resolve.' };
    }

    const timeline = project.GetCurrentTimeline && project.GetCurrentTimeline();
    if (!timeline) {
      return { ok: false, error: 'Nenhuma timeline ativa no DaVinci Resolve.' };
    }

    const clip = timeline.GetCurrentVideoItem && timeline.GetCurrentVideoItem();
    if (!clip) {
      return {
        ok: false,
        error: 'Posicione a agulha sobre um clipe de vídeo na timeline antes de aplicar o Speed Ramp.'
      };
    }

    const srOpts = {
      preset: String(p.preset || 'fast_slow_fast').trim(),
      speedIn: clampMacroNumber(p.speedIn, 0.25, 5.0, 2.5),
      speedOut: clampMacroNumber(p.speedOut, 0.25, 5.0, 2.5),
      easing: clampMacroNumber(p.easing, 0, 100, 70)
    };

    return await runSpeedRampCompRoundTrip(res, clip, srOpts, isRemove);
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
});

/* ============================================================================
 * CICLO DE VIDA ELECTRON
 * ============================================================================ */

app.whenReady().then(function () {
  createWindow();

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('before-quit', function () {
  try {
    if (WorkflowIntegration && typeof WorkflowIntegration.CleanUp === 'function') {
      WorkflowIntegration.CleanUp();
    }
  } catch (_err) {
    // Encerramento limpo
  }
});

app.on('window-all-closed', function () {
  app.quit();
});
