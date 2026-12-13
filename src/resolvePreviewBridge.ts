export interface SimulatedVideoTrack {
  index: number;
  label: string;
  hasClipAtFirstFrame: boolean;
  clipName: string;
  isCover?: boolean;
  isVfx?: boolean;
}

export interface SimulatedCapasFile {
  name: string;
  path: string;
  kind: 'frame' | 'capa';
  updatedAt: string;
}

export interface SimulatedVfxFile {
  name: string;
  path: string;
  kind: 'ref' | 'video' | 'image';
  updatedAt: string;
}

export interface SimulatedLancaResolveState {
  projectName: string;
  timelineName: string;
  currentTimecode: string;
  capasDir: string;
  vfxDir: string;
  tracks: SimulatedVideoTrack[];
  capasFiles: SimulatedCapasFile[];
  vfxFiles: SimulatedVfxFile[];
  lastExportedPngPath: string;
}

const SAMPLE_FRAME_URL = '/src/assets/images/frame_cena_vertical_1797109078710.jpg';
const STORAGE_CONFIG_KEY = 'lanca_ai_preview_config_v1';
const STORAGE_LAYOUTS_KEY = 'lanca_ai_preview_layouts_v1';

export function createInitialResolveState(): SimulatedLancaResolveState {
  return {
    projectName: 'Podcast_Studio_Ep04',
    timelineName: 'Reels_Corte_Principal_9x16',
    currentTimecode: '01:00:14:18',
    capasDir: 'D:\\Producao\\Episodio_04\\CAPAS',
    vfxDir: 'D:\\Producao\\Episodio_04\\VFX_IA',
    tracks: [
      {
        index: 1,
        label: 'V1',
        hasClipAtFirstFrame: true,
        clipName: 'A004_Camera_Principal_4K.mov',
      },
      {
        index: 2,
        label: 'V2',
        hasClipAtFirstFrame: false,
        clipName: '',
      },
    ],
    capasFiles: [],
    vfxFiles: [],
    lastExportedPngPath: '',
  };
}

function nowTimeLabel() {
  const d = new Date();
  return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function fileTimestamp() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function delay(ms: number) {
  return new Promise<void>((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

type EventListener = (data: unknown) => void;

export function createPreviewBridge(
  getState: () => SimulatedLancaResolveState,
  updateState: (updater: (prev: SimulatedLancaResolveState) => SimulatedLancaResolveState) => void
) {
  const listeners = new Map<string, Set<EventListener>>();

  function emit(channel: string, data: unknown) {
    const channelListeners = listeners.get(channel);
    if (!channelListeners) return;
    channelListeners.forEach((cb) => {
      try {
        cb(data);
      } catch {
        // Ignora erro de ouvinte descartado
      }
    });
  }

  return {
    on(channel: string, handler: EventListener) {
      if (!listeners.has(channel)) {
        listeners.set(channel, new Set());
      }
      listeners.get(channel)!.add(handler);
    },

    async invoke(channel: string, payload?: Record<string, unknown>) {
      const current = getState();

      switch (channel) {
        case 'capturar-frame': {
          const fileName = `FRAME_${fileTimestamp()}.png`;
          const framePath = `${current.capasDir}\\${fileName}`;

          updateState((prev) => ({
            ...prev,
            capasFiles: [
              {
                name: fileName,
                path: framePath,
                kind: 'frame',
                updatedAt: nowTimeLabel(),
              },
              ...prev.capasFiles,
            ],
          }));

          return {
            ok: true,
            framePath,
            imageDataUrl: SAMPLE_FRAME_URL,
            timecode: current.currentTimecode,
            capasDir: current.capasDir,
            capasFolderName: 'CAPAS',
          };
        }

        case 'exportar-e-inserir-capa': {
          const pngName = `CAPA_LancaAI_${fileTimestamp()}.png`;
          const capasDir = String(payload?.capasDir || current.capasDir);
          const pngPath = `${capasDir}\\${pngName}`;

          let highestOccupied = 0;
          for (const track of current.tracks) {
            if (track.hasClipAtFirstFrame && track.index > highestOccupied) {
              highestOccupied = track.index;
            }
          }
          const targetTrack = highestOccupied + 1;

          updateState((prev) => {
            const nextTracks = [...prev.tracks];
            while (nextTracks.length < targetTrack) {
              const nextIdx = nextTracks.length + 1;
              nextTracks.push({
                index: nextIdx,
                label: `V${nextIdx}`,
                hasClipAtFirstFrame: false,
                clipName: '',
              });
            }

            const updatedTracks = nextTracks.map((t) =>
              t.index === targetTrack
                ? {
                    ...t,
                    hasClipAtFirstFrame: true,
                    clipName: pngName,
                    isCover: true,
                    isVfx: false,
                  }
                : t
            );

            return {
              ...prev,
              currentTimecode: '01:00:00:00',
              tracks: updatedTracks,
              lastExportedPngPath: pngPath,
              capasFiles: [
                {
                  name: pngName,
                  path: pngPath,
                  kind: 'capa',
                  updatedAt: nowTimeLabel(),
                },
                ...prev.capasFiles,
              ],
            };
          });

          return {
            ok: true,
            pngPath,
            trackIndex: targetTrack,
            startFrame: 86400,
            message: `Capa 1080x1920 inserida no 1º frame da faixa V${targetTrack} com sucesso!`,
          };
        }

        case 'atualizar-capa-disco': {
          const targetPath = String(payload?.pngPath || current.lastExportedPngPath);
          if (!targetPath) {
            return {
              ok: false,
              error: 'Nenhuma capa foi inserida ainda. Clique primeiro em "Inserir Capa no 1º Frame".',
            };
          }

          updateState((prev) => ({
            ...prev,
            capasFiles: prev.capasFiles.map((f) =>
              f.path === targetPath ? { ...f, updatedAt: `${nowTimeLabel()} (atualizado)` } : f
            ),
          }));

          return {
            ok: true,
            pngPath: targetPath,
            message: 'Capa atualizada em disco! O DaVinci Resolve recarrega a imagem automaticamente.',
          };
        }

        case 'vfx-capturar-frame': {
          const fileName = `REF_${fileTimestamp()}.png`;
          const framePath = `${current.vfxDir}\\${fileName}`;

          updateState((prev) => ({
            ...prev,
            vfxFiles: [
              {
                name: fileName,
                path: framePath,
                kind: 'ref',
                updatedAt: nowTimeLabel(),
              },
              ...prev.vfxFiles,
            ],
          }));

          return {
            ok: true,
            framePath,
            imageDataUrl: SAMPLE_FRAME_URL,
            timecode: current.currentTimecode,
            vfxDir: current.vfxDir,
          };
        }

        case 'vfx-gerar-midia': {
          const jobId = String(payload?.jobId || `vfx-${Date.now()}`);
          const mode = payload?.mode === 'image' ? 'image' : 'video';
          const modelSlug = String(
            payload?.modelSlug ||
              (mode === 'video' ? 'alibaba/wan-2.6' : 'google/gemini-2.5-flash-image-preview')
          );
          const prompt = String(payload?.prompt || '');
          const vfxDir = String(payload?.vfxDir || current.vfxDir);

          emit('vfx-progresso', {
            jobId,
            percent: 16,
            stage: 'enviando',
            message: `Enviando frame e prompt para o OpenRouter (${modelSlug})...`,
          });
          await delay(650);

          emit('vfx-progresso', {
            jobId,
            percent: 48,
            stage: 'processando',
            message:
              mode === 'video'
                ? 'Renderizando vídeo IA em segundo plano na nuvem...'
                : 'Processando edição de cena em segundo plano...',
          });
          await delay(800);

          emit('vfx-progresso', {
            jobId,
            percent: 84,
            stage: 'baixando',
            message: 'Baixando resultado para a subpasta VFX_IA...',
          });
          await delay(650);

          const fileName =
            mode === 'video'
              ? `VFX_VIDEO_${fileTimestamp()}.mp4`
              : `VFX_IMG_${fileTimestamp()}.png`;
          const filePath = `${vfxDir}\\${fileName}`;

          updateState((prev) => ({
            ...prev,
            vfxFiles: [
              {
                name: fileName,
                path: filePath,
                kind: mode,
                updatedAt: nowTimeLabel(),
              },
              ...prev.vfxFiles,
            ],
          }));

          emit('vfx-progresso', {
            jobId,
            percent: 100,
            stage: 'concluido',
            message: `Salvo em VFX_IA/${fileName}`,
          });

          return {
            ok: true,
            id: jobId,
            mode,
            filePath,
            fileName,
            previewUrl: mode === 'video' ? '' : SAMPLE_FRAME_URL,
            thumbUrl: SAMPLE_FRAME_URL,
            vfxDir,
            modelSlug,
            prompt,
            createdAt: new Date().toLocaleTimeString('pt-BR', {
              hour: '2-digit',
              minute: '2-digit',
            }),
          };
        }

        case 'vfx-enviar-timeline': {
          const filePath = String(payload?.filePath || '');
          const clipName = filePath.split('\\').pop() || 'VFX_IA_Clip.mp4';

          let highestOccupied = 0;
          for (const track of current.tracks) {
            if (track.hasClipAtFirstFrame && track.index > highestOccupied) {
              highestOccupied = track.index;
            }
          }
          const targetTrack = highestOccupied + 1;

          updateState((prev) => {
            const nextTracks = [...prev.tracks];
            while (nextTracks.length < targetTrack) {
              const nextIdx = nextTracks.length + 1;
              nextTracks.push({
                index: nextIdx,
                label: `V${nextIdx}`,
                hasClipAtFirstFrame: false,
                clipName: '',
              });
            }

            const updatedTracks = nextTracks.map((t) =>
              t.index === targetTrack
                ? {
                    ...t,
                    hasClipAtFirstFrame: true,
                    clipName,
                    isCover: false,
                    isVfx: true,
                  }
                : t
            );

            return {
              ...prev,
              tracks: updatedTracks,
            };
          });

          return {
            ok: true,
            trackIndex: targetTrack,
            recordFrame: 86754,
            message: `Mídia inserida acima da agulha na faixa V${targetTrack} com sucesso!`,
          };
        }

        case 'obter-info-timeline': {
          const pastaProjeto = current.vfxDir.replace(/[\\/]VFX_IA$/i, '');
          return {
            ok: true,
            timelineResolutionWidth: 1080,
            timelineResolutionHeight: 1920,
            timelineFrameRate: '30',
            fps: 30,
            timecode: current.currentTimecode,
            startFrame: 86400,
            recordFrame: 86838,
            orientacao: '9:16',
            aspectRatio: '9:16',
            pastaProjeto,
            timelineName: current.timelineName,
          };
        }

        case 'capturar-frame-vfx': {
          const fileName = `REF_${fileTimestamp()}.png`;
          const refsDir = `${current.vfxDir}\\refs`;
          const framePath = `${refsDir}\\${fileName}`;
          const pastaProjeto = current.vfxDir.replace(/[\\/]VFX_IA$/i, '');

          updateState((prev) => ({
            ...prev,
            vfxFiles: [
              {
                name: fileName,
                path: framePath,
                kind: 'ref',
                updatedAt: nowTimeLabel(),
              },
              ...prev.vfxFiles,
            ],
          }));

          return {
            ok: true,
            path: framePath,
            dataUrl: SAMPLE_FRAME_URL,
            timecode: current.currentTimecode,
            recordFrame: 86838,
            pastaProjeto,
            vfxDir: current.vfxDir,
          };
        }

        case 'salvar-resultado-vfx': {
          const tipoRaw = String(payload?.tipo || 'video').toLowerCase();
          const isVideo = tipoRaw === 'video' || tipoRaw === 'mp4';
          const ext = isVideo ? '.mp4' : '.png';
          const prefix = isVideo ? 'VFX_VIDEO_' : 'VFX_IMG_';
          const fileName = `${prefix}${fileTimestamp()}${ext}`;
          const filePath = `${current.vfxDir}\\${fileName}`;

          updateState((prev) => ({
            ...prev,
            vfxFiles: [
              {
                name: fileName,
                path: filePath,
                kind: isVideo ? 'video' : 'image',
                updatedAt: nowTimeLabel(),
              },
              ...prev.vfxFiles,
            ],
          }));

          return {
            ok: true,
            filePath,
            path: filePath,
            fileName,
            vfxDir: current.vfxDir,
            tipo: isVideo ? 'video' : 'imagem',
          };
        }

        case 'inserir-vfx-timeline': {
          const filePath = String(payload?.filePath || payload?.path || '');
          const clipName = filePath.split('\\').pop() || 'VFX_IA_Clip.mp4';
          const recordFrame =
            payload?.recordFrame !== undefined && payload?.recordFrame !== null && payload?.recordFrame !== ''
              ? Number(payload.recordFrame)
              : 86838;

          let highestOccupied = 0;
          for (const track of current.tracks) {
            if (track.hasClipAtFirstFrame && track.index > highestOccupied) {
              highestOccupied = track.index;
            }
          }
          const targetTrack = highestOccupied + 1;

          updateState((prev) => {
            const nextTracks = [...prev.tracks];
            while (nextTracks.length < targetTrack) {
              const nextIdx = nextTracks.length + 1;
              nextTracks.push({
                index: nextIdx,
                label: `V${nextIdx}`,
                hasClipAtFirstFrame: false,
                clipName: '',
              });
            }

            const updatedTracks = nextTracks.map((t) =>
              t.index === targetTrack
                ? {
                    ...t,
                    hasClipAtFirstFrame: true,
                    clipName,
                    isCover: false,
                    isVfx: true,
                  }
                : t
            );

            return {
              ...prev,
              tracks: updatedTracks,
            };
          });

          return {
            ok: true,
            trackIndex: targetTrack,
            recordFrame,
            filePath,
            message: `Mídia inserida no frame ${recordFrame} da faixa V${targetTrack} com sucesso!`,
          };
        }

        case 'listar-fontes-sistema': {
          const fonts = [
            'Anton',
            'Arial',
            'Arial Black',
            'Bahnschrift',
            'Bebas Neue',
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
            'Futura',
            'Gabriola',
            'Garamond',
            'Georgia',
            'Helvetica',
            'Impact',
            'Inter',
            'Lato',
            'Lucida Console',
            'Merriweather',
            'Montserrat',
            'Nunito',
            'Open Sans',
            'Oswald',
            'Palatino Linotype',
            'Playfair Display',
            'Poppins',
            'Raleway',
            'Roboto',
            'Segoe Print',
            'Segoe Script',
            'Segoe UI',
            'Segoe UI Black',
            'Tahoma',
            'Times New Roman',
            'Trebuchet MS',
            'Verdana',
          ];
          return {
            ok: true,
            fonts,
            count: fonts.length,
            source: 'preview-davinci-windows',
          };
        }

        case 'listar-perfis-drx': {
          const dir = 'C:\\Users\\Editor\\Documents\\LancaAI\\PowerGrades';
          return {
            ok: true,
            dir,
            perfis: [
              {
                nome: 'Sony_SLog3_to_DWG_to_Rec709',
                path: `${dir}\\Sony_SLog3_to_DWG_to_Rec709.drx`,
              },
              {
                nome: 'ARRI_LogC3_to_DWG_to_Rec709',
                path: `${dir}\\ARRI_LogC3_to_DWG_to_Rec709.drx`,
              },
              {
                nome: 'BMD_Gen5_to_DWG_to_Rec709',
                path: `${dir}\\BMD_Gen5_to_DWG_to_Rec709.drx`,
              },
            ],
          };
        }

        case 'abrir-pasta-powergrades': {
          return {
            ok: true,
            dir: 'C:\\Users\\Editor\\Documents\\LancaAI\\PowerGrades',
            mensagem: 'Pasta PowerGrades (C:\\Users\\Editor\\Documents\\LancaAI\\PowerGrades) pronta no Windows.',
          };
        }

        case 'abrir-pasta-luts': {
          return {
            ok: true,
            dir: 'C:\\ProgramData\\Blackmagic Design\\DaVinci Resolve\\Support\\LUT\\LancaAI',
            mensagem: 'Pasta LUT/LancaAI (_Ativos por projeto e Biblioteca) pronta no Windows.',
          };
        }

        case 'capturar-frame-color': {
          const pastaBase = current.vfxDir.replace(/[\\/]VFX_IA$/i, '');
          const pastaColor = `${pastaBase}\\COLOR`;
          const framePath = `${pastaColor}\\refs\\COLOR_REF_${fileTimestamp()}.png`;
          return {
            ok: true,
            path: framePath,
            dataUrl: SAMPLE_FRAME_URL,
            timecode: current.currentTimecode,
            clipName: current.tracks[0]?.clipName || 'A004_Camera_Principal_4K.mov',
            pastaColor,
          };
        }

        case 'aplicar-color-davinci': {
          const nomeLut = String(payload?.nomeBiblioteca || payload?.nomeLut || 'LancaAI_Look').replace(/\.cube$/i, '');
          const salvarNaBiblioteca = Boolean(payload?.salvarNaBiblioteca);
          const apenasExportar = Boolean(payload?.apenasExportar);
          const drxPath = String(payload?.drxPath || '');
          const nodeIndexLut = Number(payload?.nodeIndexLut) || 1;
          const ativarTextura = Boolean(payload?.ativarTextura);
          const nodeIndexTextura = Number(payload?.nodeIndexTextura) || 0;
          const mistParams = payload?.mistParams as
            | { enabled?: boolean; strength?: number; warmth?: number; halation?: number }
            | undefined;
          const clipName = current.tracks[0]?.clipName || 'A004_Camera_Principal_4K.mov';
          const clipSlug = clipName.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[^a-zA-Z0-9_-]+/g, '_');
          const lutPath =
            apenasExportar || salvarNaBiblioteca
              ? `C:\\ProgramData\\Blackmagic Design\\DaVinci Resolve\\Support\\LUT\\LancaAI\\Biblioteca\\${nomeLut}.cube`
              : `C:\\ProgramData\\Blackmagic Design\\DaVinci Resolve\\Support\\LUT\\LancaAI\\_Ativos\\${current.projectName}\\${clipSlug}_N${nodeIndexLut}.cube`;

          if (apenasExportar) {
            return {
              ok: true,
              lutPath,
              savedInLibrary: true,
              mensagem: `Look "${nomeLut}.cube" salvo na Biblioteca (LUT/LancaAI/Biblioteca/)!`,
            };
          }

          const parts = [
            salvarNaBiblioteca
              ? `Look "${nomeLut}.cube" salvo na Biblioteca e aplicado no nó ${nodeIndexLut}`
              : `Cor atualizada em "${clipName}" (sobrescrito sem acumular LUTs) no nó ${nodeIndexLut}`,
          ];
          if (drxPath) {
            const drxName = drxPath.split('\\').pop() || 'PowerGrade.drx';
            parts.push(`DRX "${drxName}" carregado`);
            if (nodeIndexTextura > 0) {
              parts.push(`Nó de textura ${nodeIndexTextura} ${ativarTextura ? 'ativado' : 'desativado'}`);
            }
          }

          const mistActive =
            Boolean(mistParams?.enabled) &&
            ((Number(mistParams?.strength) || 0) > 0 || (Number(mistParams?.halation) || 0) > 0);

          if (mistActive) {
            const mistPct = Math.round((Number(mistParams?.strength) || 0) * 100);
            const halPct = Math.round((Number(mistParams?.halation) || 0) * 100);
            const detail = halPct > 0 ? `Mist ${mistPct}% + Halation ${halPct}%` : `Mist ${mistPct}%`;
            parts.push(`Mist 3-Bandas Linear aplicado no Fusion (${detail})`);
          }

          return {
            ok: true,
            lutPath,
            savedInLibrary: salvarNaBiblioteca,
            mistApplied: mistActive,
            mistAplicado: mistActive,
            mistRemovido: !mistActive,
            mensagem: parts.join(' · ') + '!',
          };
        }

        case 'carregar-dados': {
          let config = {
            apiKey: '',
            modelSlug: 'qwen/qwen-2.5-coder-32b-instruct',
            vfxVideoModelSlug: 'alibaba/wan-2.6',
            vfxImageModelSlug: 'google/gemini-2.5-flash-image-preview',
          };
          let customLayouts: unknown[] = [];

          try {
            const rawCfg = localStorage.getItem(STORAGE_CONFIG_KEY);
            if (rawCfg) config = { ...config, ...JSON.parse(rawCfg) };
            const rawLay = localStorage.getItem(STORAGE_LAYOUTS_KEY);
            if (rawLay) {
              const parsed = JSON.parse(rawLay);
              if (Array.isArray(parsed)) customLayouts = parsed;
            }
          } catch {
            // Fallback seguro
          }

          return {
            ok: true,
            dataDir: 'C:\\Users\\Editor\\Documents\\LancaAI',
            config,
            customLayouts,
            resolveConnected: true,
            resolveError: '',
          };
        }

        case 'salvar-dados': {
          try {
            if (payload?.config) {
              localStorage.setItem(STORAGE_CONFIG_KEY, JSON.stringify(payload.config));
            }
            if (Array.isArray(payload?.customLayouts)) {
              localStorage.setItem(STORAGE_LAYOUTS_KEY, JSON.stringify(payload.customLayouts));
            }
          } catch {
            // Ignora erro de quota
          }
          return {
            ok: true,
            dataDir: 'C:\\Users\\Editor\\Documents\\LancaAI',
          };
        }

        default:
          return { ok: false, error: `Canal IPC não reconhecido: ${channel}` };
      }
    },
  };
}
