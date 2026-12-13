import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  FileCode2,
  Film,
  FolderOpen,
  Layers,
  RotateCcw,
} from 'lucide-react';
import manifestXml from './plugin-source/manifest.xml?raw';
import packageJson from './plugin-source/package.json?raw';
import mainJs from './plugin-source/main.js?raw';
import indexHtml from './plugin-source/index.html?raw';
import templatesJs from './plugin-source/templates.js?raw';
import colorEngineJs from './plugin-source/color_engine.js?raw';
import {
  createInitialResolveState,
  createPreviewBridge,
  type SimulatedLancaResolveState,
} from './resolvePreviewBridge';

type MainTab = 'preview' | 'files' | 'install';
type PluginFileKey =
  | 'manifest.xml'
  | 'package.json'
  | 'main.js'
  | 'index.html'
  | 'templates.js'
  | 'color_engine.js';

interface PluginFileDescriptor {
  key: PluginFileKey;
  role: string;
  language: string;
  content: string;
  lines: number;
  sizeKb: string;
}

const WINDOWS_INSTALL_PATH =
  'C:\\ProgramData\\Blackmagic Design\\DaVinci Resolve\\Support\\Workflow Integration Plugins\\LancaAI\\';

function downloadTextFile(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

export default function App() {
  const [activeTab, setActiveTab] = useState<MainTab>('preview');
  const [selectedFile, setSelectedFile] = useState<PluginFileKey>('index.html');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [resolveState, setResolveState] = useState<SimulatedLancaResolveState>(() =>
    createInitialResolveState()
  );

  const stateRef = useRef<SimulatedLancaResolveState>(resolveState);
  stateRef.current = resolveState;

  const [iframeRevision, setIframeRevision] = useState(0);

  const previewBridge = useMemo(
    () =>
      createPreviewBridge(
        () => stateRef.current,
        (updater) => setResolveState(updater)
      ),
    []
  );

  // Disponibiliza a ponte simulada apenas no iframe de prévia (os 4 arquivos para download são 100% puros)
  (
    window as Window & { __LANCA_AI_PREVIEW_BRIDGE__?: typeof previewBridge }
  ).__LANCA_AI_PREVIEW_BRIDGE__ = previewBridge;

  useEffect(() => {
    const win = window as Window & {
      __LANCA_AI_PREVIEW_BRIDGE__?: typeof previewBridge;
    };
    win.__LANCA_AI_PREVIEW_BRIDGE__ = previewBridge;
    return () => {
      delete win.__LANCA_AI_PREVIEW_BRIDGE__;
    };
  }, [previewBridge]);

  const previewSrcDoc = useMemo(() => {
    const safeInlineTemplates = templatesJs.replace(/<\/script>/gi, '<\\/script>');
    const safeInlineColorEngine = colorEngineJs.replace(/<\/script>/gi, '<\\/script>');
    return indexHtml
      .replace(
        '<head>',
        '<head><script>window.electronAPI = window.parent.__LANCA_AI_PREVIEW_BRIDGE__;</script>'
      )
      .replace('<script src="templates.js"></script>', `<script>${safeInlineTemplates}</script>`)
      .replace('<script src="color_engine.js"></script>', `<script>${safeInlineColorEngine}</script>`);
  }, []);

  const pluginFiles: PluginFileDescriptor[] = useMemo(() => {
    const defs: Array<{ key: PluginFileKey; role: string; language: string; content: string }> = [
      {
        key: 'manifest.xml',
        role: 'Registro do plugin com Id com.lancavideos.ai no DaVinci Resolve Studio',
        language: 'XML',
        content: manifestXml,
      },
      {
        key: 'package.json',
        role: 'Manifesto Electron limpo sem dependências npm ou etapa de build',
        language: 'JSON',
        content: packageJson,
      },
      {
        key: 'main.js',
        role: 'WorkflowIntegration.node + IPC Capas + Fontes + VFX & Vídeo IA + Color (.cube/.drx)',
        language: 'JavaScript (CommonJS)',
        content: mainJs,
      },
      {
        key: 'index.html',
        role: 'Interface completa: Estúdio de Capas, VFX & Vídeo IA e Color (Cortina Antes/Depois + .cube/.drx)',
        language: 'HTML5 + CSS3 + Vanilla JS',
        content: indexHtml,
      },
      {
        key: 'templates.js',
        role: 'Biblioteca completa com 18 templates 1080×1920 4:5 (incluindo CAPA QUALITÁ e CAPA TIKTOK)',
        language: 'JavaScript (Vanilla)',
        content: templatesJs,
      },
      {
        key: 'color_engine.js',
        role: 'Motor de cor 1:1 (Física de Película, Mist 3-Bandas + Halation, .cube 33x33x33 e 7 presets)',
        language: 'JavaScript (Vanilla)',
        content: colorEngineJs,
      },
    ];

    return defs.map((item) => ({
      ...item,
      lines: item.content.split('\n').length,
      sizeKb: (new Blob([item.content]).size / 1024).toFixed(1),
    }));
  }, []);

  const currentFileDescriptor =
    pluginFiles.find((f) => f.key === selectedFile) || pluginFiles[0];

  const handleCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 2000);
    }
  };

  const handleDownloadAll = () => {
    pluginFiles.forEach((file, index) => {
      window.setTimeout(() => {
        downloadTextFile(file.key, file.content);
      }, index * 180);
    });
  };

  const handleResetSimulation = () => {
    setResolveState(createInitialResolveState());
    setIframeRevision((v) => v + 1);
  };

  const handleToggleTrackOccupancy = (trackIndex: number) => {
    setResolveState((prev) => ({
      ...prev,
      tracks: prev.tracks.map((t) =>
        t.index === trackIndex
          ? {
              ...t,
              hasClipAtFirstFrame: !t.hasClipAtFirstFrame,
              clipName: !t.hasClipAtFirstFrame ? `B_Roll_Faixa_V${trackIndex}.mov` : '',
              isCover: false,
              isVfx: false,
            }
          : t
      ),
    }));
  };

  return (
    <div className="min-h-screen bg-[#111215] text-[#F1F3F5] flex flex-col">
      {/* Top Bar Contract: 3 zones separated by gap-8 */}
      <header className="h-14 border-b border-[#252831] bg-[#16181D] px-6 flex items-center justify-between gap-8 shrink-0">
        <span className="text-[16px] font-bold tracking-tight text-[#F3F4F6] whitespace-nowrap shrink-0">
          Lança AI
        </span>

        <nav className="flex items-center gap-7 text-sm font-medium" aria-label="Navegação principal">
          <button
            type="button"
            onClick={() => setActiveTab('preview')}
            className={`py-1 transition-colors whitespace-nowrap shrink-0 border-b-2 cursor-pointer ${
              activeTab === 'preview'
                ? 'border-[#F5A524] text-[#F3F4F6]'
                : 'border-transparent text-[#9AA1B1] hover:text-[#F3F4F6]'
            }`}
          >
            Prévia Interativa
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('files')}
            className={`py-1 transition-colors whitespace-nowrap shrink-0 border-b-2 cursor-pointer ${
              activeTab === 'files'
                ? 'border-[#F5A524] text-[#F3F4F6]'
                : 'border-transparent text-[#9AA1B1] hover:text-[#F3F4F6]'
            }`}
          >
            Arquivos do Plugin
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('install')}
            className={`py-1 transition-colors whitespace-nowrap shrink-0 border-b-2 cursor-pointer ${
              activeTab === 'install'
                ? 'border-[#F5A524] text-[#F3F4F6]'
                : 'border-transparent text-[#9AA1B1] hover:text-[#F3F4F6]'
            }`}
          >
            Instalação Windows
          </button>
        </nav>

        <div className="shrink-0">
          <button
            type="button"
            onClick={handleDownloadAll}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-md bg-[#F5A524] hover:bg-[#FFB63D] text-[#141519] text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            Baixar Arquivos
          </button>
        </div>
      </header>

      {/* VIEW 1: LIVE PREVIEW OF LANÇA AI ELECTRON PLUGIN */}
      {activeTab === 'preview' && (
        <main className="flex-1 grid grid-cols-1 xl:grid-cols-[1fr_330px] min-h-0">
          <section className="p-4 flex flex-col min-h-0">
            <div className="flex items-center justify-between gap-4 mb-2.5">
              <div className="flex items-center gap-2.5 text-xs text-[#9AA1B1]">
                <span className="text-[#F1F3F5] font-semibold">
                  Janela Electron 1220×820 (index.html puro)
                </span>
                <span aria-hidden="true">·</span>
                <span>com.lancavideos.ai</span>
                <span aria-hidden="true">·</span>
                <span>100% Vanilla HTML5/CSS3/JS</span>
              </div>

              <button
                type="button"
                onClick={() => setActiveTab('files')}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#F5A524] hover:text-[#FFB63D] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <FileCode2 className="w-3.5 h-3.5" aria-hidden="true" />
                Ver os 4 arquivos
              </button>
            </div>

            <div className="flex-1 rounded-xl border border-[#2A2E37] bg-[#141519] overflow-hidden flex flex-col min-h-[700px]">
              <div className="h-8 px-3.5 bg-[#1C1E24] border-b border-[#2A2E37] flex items-center justify-between text-xs text-[#9AA1B1] select-none shrink-0">
                <div className="flex items-center gap-2">
                  <span className="font-medium text-[#E5E7EB]">Lança AI — Estúdio de Capas</span>
                  <span aria-hidden="true">·</span>
                  <span>DaVinci Resolve Studio (Windows)</span>
                </div>
                <span className="font-mono text-[11px] text-[#707786]">1220 × 820</span>
              </div>

              <iframe
                key={iframeRevision}
                srcDoc={previewSrcDoc}
                title="Prévia ao vivo do plugin Lança AI"
                className="w-full flex-1 border-0 bg-[#141519]"
              />
            </div>
          </section>

          {/* Simulador de Timeline & Pasta CAPAS do DaVinci Resolve */}
          <aside className="border-t xl:border-t-0 xl:border-l border-[#252831] bg-[#16181D] p-5 flex flex-col gap-5 overflow-y-auto">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-[#F3F4F6]">
                  Simulador DaVinci Resolve
                </h2>
                <p className="text-xs text-[#8C93A3] mt-0.5">
                  Teste captura, faixas V1–V3, CAPAS e VFX_IA
                </p>
              </div>
              <button
                type="button"
                onClick={handleResetSimulation}
                title="Reiniciar simulação"
                className="p-2 rounded-md border border-[#2A2E37] bg-[#1E2128] hover:bg-[#272B34] text-[#A1A7B5] hover:text-[#F3F4F6] transition-colors cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>

            <div className="space-y-2 border-t border-[#252831] pt-4 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[#8C93A3]">Projeto</span>
                <span className="font-medium text-[#F3F4F6] truncate">
                  {resolveState.projectName}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[#8C93A3]">Timeline</span>
                <span className="font-medium text-[#F3F4F6] truncate">
                  {resolveState.timelineName}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[#8C93A3]">Agulha atual</span>
                <span className="font-mono text-[#F5A524]">{resolveState.currentTimecode}</span>
              </div>
            </div>

            {/* Faixas de Video no 1o Frame */}
            <div className="border-t border-[#252831] pt-4">
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs font-semibold text-[#E5E7EB] flex items-center gap-1.5">
                  <Layers className="w-3.5 h-3.5 text-[#F5A524]" aria-hidden="true" />
                  Faixas no 1º Frame
                </span>
                <span className="text-[11px] text-[#8C93A3]">Clique p/ simular ocupação</span>
              </div>

              <div className="flex flex-col-reverse gap-1.5">
                {resolveState.tracks.map((track) => (
                  <button
                    key={track.index}
                    type="button"
                    onClick={() => handleToggleTrackOccupancy(track.index)}
                    className={`w-full text-left px-2.5 py-2 rounded-md border text-xs flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                      track.isCover
                        ? 'bg-[#F5A524]/15 border-[#F5A524]/60 text-[#FEF3C7]'
                        : track.isVfx
                          ? 'bg-[#22C55E]/15 border-[#22C55E]/60 text-[#DCFCE7]'
                          : track.hasClipAtFirstFrame
                            ? 'bg-[#1D2028] border-[#333846] text-[#E5E7EB]'
                            : 'bg-[#111215] border-[#23262F] text-[#707786]'
                    }`}
                  >
                    <span className="font-mono font-semibold shrink-0">{track.label}</span>
                    <span className="truncate">
                      {track.hasClipAtFirstFrame ? track.clipName : 'Livre na agulha'}
                    </span>
                  </button>
                ))}
              </div>
            </div>

            {/* Arquivos gerados na pasta CAPAS */}
            <div className="border-t border-[#252831] pt-4">
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs font-semibold text-[#E5E7EB] flex items-center gap-1.5">
                  <FolderOpen className="w-3.5 h-3.5 text-[#F5A524]" aria-hidden="true" />
                  Subpasta CAPAS
                </span>
                <span className="font-mono text-xs text-[#8C93A3]">
                  {resolveState.capasFiles.length}
                </span>
              </div>

              <div className="font-mono text-[11px] text-[#707786] truncate mb-2.5">
                {resolveState.capasDir}
              </div>

              {resolveState.capasFiles.length === 0 ? (
                <p className="text-xs text-[#707786] leading-relaxed">
                  Clique em &quot;Capturar Frame da Agulha&quot; no Passo 1 ou em &quot;Inserir Capa no 1º Frame&quot; para ver os PNGs gerados aqui.
                </p>
              ) : (
                <ul className="space-y-1.5">
                  {resolveState.capasFiles.map((file) => (
                    <li
                      key={file.path}
                      className="px-2.5 py-2 rounded-md bg-[#111215] border border-[#23262F] text-xs space-y-0.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[#F3F4F6] truncate">{file.name}</span>
                        <span
                          className={`text-[11px] font-medium shrink-0 ${
                            file.kind === 'capa' ? 'text-[#22C55E]' : 'text-[#F5A524]'
                          }`}
                        >
                          {file.kind === 'capa' ? '1080×1920' : 'Still'}
                        </span>
                      </div>
                      <div className="text-[11px] text-[#707786] font-mono">{file.updatedAt}</div>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {/* Arquivos gerados na pasta VFX_IA */}
            <div className="border-t border-[#252831] pt-4">
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs font-semibold text-[#E5E7EB] flex items-center gap-1.5">
                  <FolderOpen className="w-3.5 h-3.5 text-[#22C55E]" aria-hidden="true" />
                  Subpasta VFX_IA
                </span>
                <span className="font-mono text-xs text-[#8C93A3]">
                  {resolveState.vfxFiles.length}
                </span>
              </div>

              <div className="font-mono text-[11px] text-[#707786] truncate mb-2.5">
                {resolveState.vfxDir}
              </div>

              {resolveState.vfxFiles.length === 0 ? (
                <p className="text-xs text-[#707786] leading-relaxed">
                  Abra a aba &quot;VFX &amp; Vídeo IA&quot;, capture o frame da agulha e gere um vídeo ou cena editada para vê-lo salvo aqui.
                </p>
              ) : (
                <ul className="space-y-1.5">
                  {resolveState.vfxFiles.map((file) => (
                    <li
                      key={file.path}
                      className="px-2.5 py-2 rounded-md bg-[#111215] border border-[#23262F] text-xs space-y-0.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[#F3F4F6] truncate">{file.name}</span>
                        <span
                          className={`text-[11px] font-medium shrink-0 ${
                            file.kind === 'video'
                              ? 'text-[#22C55E]'
                              : file.kind === 'image'
                                ? 'text-[#38BDF8]'
                                : 'text-[#F5A524]'
                          }`}
                        >
                          {file.kind === 'video' ? 'MP4' : file.kind === 'image' ? 'PNG' : 'Ref'}
                        </span>
                      </div>
                      <div className="text-[11px] text-[#707786] font-mono">{file.updatedAt}</div>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="border-t border-[#252831] pt-4 text-xs text-[#8C93A3] flex items-start gap-2">
              <Film className="w-4 h-4 text-[#F5A524] shrink-0 mt-0.5" aria-hidden="true" />
              <span>
                Dica: configure sua chave OpenRouter na engrenagem ⚙️ para testar tanto &quot;Criar Novo Layout com IA&quot; quanto a aba &quot;VFX &amp; Vídeo IA&quot;.
              </span>
            </div>
          </aside>
        </main>
      )}

      {/* VIEW 2: EXACT 4 COMPLETE COPY-PASTEABLE PLUGIN FILES */}
      {activeTab === 'files' && (
        <main className="flex-1 max-w-[1280px] w-full mx-auto px-6 py-7 flex flex-col min-h-0">
          <div className="flex flex-wrap items-end justify-between gap-4 mb-6">
            <div>
              <h1 className="text-2xl font-bold tracking-tight text-[#F3F4F6]">
                Lança AI — Os 4 arquivos completos do plugin
              </h1>
              <p className="text-sm text-[#9AA1B1] mt-1">
                Prontos para copiar e colar sem nenhuma etapa de build, sem npm install e sem omissões.
              </p>
            </div>
            <div className="text-xs text-[#8C93A3] font-mono">
              HTML5 · CSS3 · Vanilla JS · Electron DaVinci Resolve Studio
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-[270px_1fr] gap-5 flex-1 min-h-0">
            <div className="space-y-2">
              {pluginFiles.map((file, idx) => {
                const isSelected = file.key === selectedFile;
                return (
                  <button
                    key={file.key}
                    type="button"
                    onClick={() => setSelectedFile(file.key)}
                    className={`w-full text-left p-3.5 rounded-lg border transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-[#1D2028] border-[#F5A524]'
                        : 'bg-[#16181D] border-[#252831] hover:border-[#363B47]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-sm font-semibold text-[#F3F4F6]">
                        {file.key}
                      </span>
                      <span className="font-mono text-[11px] text-[#8C93A3]">
                        0{idx + 1}
                      </span>
                    </div>
                    <p className="text-xs text-[#9AA1B1] mt-1 leading-relaxed">
                      {file.role}
                    </p>
                    <div className="text-[11px] font-mono text-[#707786] mt-2">
                      {file.lines} linhas · {file.sizeKb} KB
                    </div>
                  </button>
                );
              })}
            </div>

            <div className="rounded-xl border border-[#252831] bg-[#16181D] flex flex-col overflow-hidden min-h-[580px]">
              <div className="px-4 py-3 border-b border-[#252831] flex flex-wrap items-center justify-between gap-3 bg-[#1A1C22]">
                <div className="flex items-center gap-3">
                  <span className="font-mono text-sm font-semibold text-[#F3F4F6]">
                    {currentFileDescriptor.key}
                  </span>
                  <span className="text-xs text-[#707786]" aria-hidden="true">·</span>
                  <span className="text-xs text-[#9AA1B1]">
                    {currentFileDescriptor.language}
                  </span>
                  <span className="text-xs text-[#707786]" aria-hidden="true">·</span>
                  <span className="font-mono text-xs text-[#9AA1B1]">
                    {currentFileDescriptor.lines} linhas
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      handleCopy(currentFileDescriptor.key, currentFileDescriptor.content)
                    }
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-[#323743] bg-[#22252E] hover:bg-[#2B2F3A] text-xs font-medium text-[#F3F4F6] transition-colors cursor-pointer"
                  >
                    {copiedKey === currentFileDescriptor.key ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-[#22C55E]" aria-hidden="true" />
                        Copiado
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                        Copiar arquivo
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      downloadTextFile(
                        currentFileDescriptor.key,
                        currentFileDescriptor.content
                      )
                    }
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[#F5A524] hover:bg-[#FFB63D] text-xs font-semibold text-[#141519] transition-colors cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" aria-hidden="true" />
                    Baixar
                  </button>
                </div>
              </div>

              <div className="flex-1 overflow-auto p-4 bg-[#111215]">
                <pre className="text-[12.5px] leading-6 text-[#D8DDE8] font-mono whitespace-pre">
                  <code>{currentFileDescriptor.content}</code>
                </pre>
              </div>
            </div>
          </div>
        </main>
      )}

      {/* VIEW 3: WINDOWS INSTALLATION GUIDE */}
      {activeTab === 'install' && (
        <main className="flex-1 max-w-[920px] w-full mx-auto px-6 py-8">
          <h1 className="text-2xl font-bold tracking-tight text-[#F3F4F6]">
            Instalação do Lança AI no DaVinci Resolve Studio (Windows)
          </h1>
          <p className="text-sm text-[#9AA1B1] mt-1.5 mb-7 max-w-[68ch]">
            Sem npm install, sem compilação e sem dependências externas. Basta copiar os 4 arquivos gerados junto com o conector oficial WorkflowIntegration.node da Blackmagic Design.
          </p>

          <div className="space-y-4">
            <div className="rounded-xl border border-[#252831] bg-[#16181D] p-5">
              <div className="text-xs font-mono text-[#F5A524] mb-1">Passo 01</div>
              <h2 className="text-base font-semibold text-[#F3F4F6] mb-2">
                Crie a pasta LancaAI no diretório de plugins do Windows
              </h2>
              <div className="flex items-center gap-2 mt-3">
                <code className="flex-1 px-3 py-2.5 rounded-md bg-[#111215] border border-[#2A2E37] text-xs text-[#E5E7EB] overflow-x-auto whitespace-nowrap">
                  {WINDOWS_INSTALL_PATH}
                </code>
                <button
                  type="button"
                  onClick={() => handleCopy('win-path', WINDOWS_INSTALL_PATH)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-md border border-[#323743] bg-[#22252E] hover:bg-[#2B2F3A] text-xs font-medium text-[#F3F4F6] shrink-0 cursor-pointer"
                >
                  {copiedKey === 'win-path' ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-[#22C55E]" aria-hidden="true" />
                      Copiado
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                      Copiar caminho
                    </>
                  )}
                </button>
              </div>
            </div>

            <div className="rounded-xl border border-[#252831] bg-[#16181D] p-5">
              <div className="text-xs font-mono text-[#F5A524] mb-1">Passo 02</div>
              <h2 className="text-base font-semibold text-[#F3F4F6] mb-2">
                Coloque os 4 arquivos + o conector oficial WorkflowIntegration.node
              </h2>
              <p className="text-sm text-[#9AA1B1] mb-3">
                Copie o arquivo <span className="font-mono text-[#F3F4F6]">WorkflowIntegration.node</span> da pasta de exemplos do DaVinci Resolve (<span className="font-mono text-xs text-[#D1D5DB]">C:\ProgramData\Blackmagic Design\DaVinci Resolve\Support\Developer\Workflow Integrations\Examples\SamplePlugin\</span>) para dentro da pasta <span className="font-mono text-[#F3F4F6]">LancaAI</span>:
              </p>
              <pre className="p-3.5 rounded-md bg-[#111215] border border-[#2A2E37] text-xs font-mono text-[#D1D5DB] leading-6 overflow-x-auto">{`LancaAI/
├── manifest.xml
├── package.json
├── main.js
├── index.html
├── templates.js
└── WorkflowIntegration.node   (copiado da pasta Developer do Resolve)`}</pre>
            </div>

            <div className="rounded-xl border border-[#252831] bg-[#16181D] p-5">
              <div className="text-xs font-mono text-[#F5A524] mb-1">Passo 03</div>
              <h2 className="text-base font-semibold text-[#F3F4F6] mb-2">
                Abra no DaVinci Resolve Studio
              </h2>
              <p className="text-sm text-[#9AA1B1]">
                Reinicie o DaVinci Resolve Studio, abra um projeto com uma timeline vertical e acesse{' '}
                <strong className="text-[#F3F4F6]">
                  Workspace &gt; Workflow Integrations &gt; Lança AI
                </strong>
                . Suas chaves e layouts criados com IA serão salvos automaticamente em{' '}
                <span className="font-mono text-[#E5E7EB]">Documentos\LancaAI\</span>.
              </p>
            </div>
          </div>
        </main>
      )}
    </div>
  );
}
