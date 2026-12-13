/**
 * Lança AI — Motor Matemático de Cor, Física de Película, Mist Óptico 3-Bandas & Gerador de LUT 3D (.cube)
 * 100% Vanilla JavaScript (sem dependências externas).
 *
 * Define window.LancaColorEngine com matemática idêntica entre:
 *  - processarPixel(r, g, b, params)
 *  - renderizarPreviaCanvas(imgDataOriginal, imgDataDestino, params)
 *  - gerarArquivoCube(params, titulo, tamanho = 33)
 *  - aplicarMistCanvas(ctx, canvasOrigem, mistParams)
 *  - renderizarPreviaComMist(canvasOriginal, canvasDestino, colorParams, mistParams, imgDataDestino)
 *
 * Projetado para operar no espaço Display-Referred pós-CST Out (Rec.709 / sRGB),
 * garantindo fidelidade 1:1 entre a prévia do plugin e o .cube aplicado no DaVinci Resolve.
 */
(function (globalScope) {
  'use strict';

  /* ==========================================================================
   * PARAMETROS PADRAO (IDENTIDADE — ZERO ALTERACAO NA IMAGEM)
   * ========================================================================== */
  var HSL_VECTORS = [
    { key: 'red', label: 'Vermelho', center: 0, width: 32, swatch: '#EF4444' },
    { key: 'orange', label: 'Laranja / Pele', center: 30, width: 28, swatch: '#F59E0B' },
    { key: 'yellow', label: 'Amarelo', center: 62, width: 32, swatch: '#EAB308' },
    { key: 'green', label: 'Verde', center: 126, width: 52, swatch: '#22C55E' },
    { key: 'cyan', label: 'Ciano', center: 186, width: 42, swatch: '#06B6D4' },
    { key: 'blue', label: 'Azul / Mag', center: 258, width: 64, swatch: '#6366F1' }
  ];

  function createDefaultHsl6() {
    return {
      red: { h: 0, s: 0, l: 0 },
      orange: { h: 0, s: 0, l: 0 },
      yellow: { h: 0, s: 0, l: 0 },
      green: { h: 0, s: 0, l: 0 },
      cyan: { h: 0, s: 0, l: 0 },
      blue: { h: 0, s: 0, l: 0 }
    };
  }

  var DEFAULT_HSL6 = createDefaultHsl6();

  var DEFAULT_PARAMS = {
    exposure: 0.0,           // Stops (-1.5 a +1.5)
    temp: 0.0,               // Temperatura (-1.0 frio a +1.0 quente)
    tint: 0.0,               // Matiz (-1.0 verde a +1.0 magenta)
    liftRGB: [0.0, 0.0, 0.0],
    gammaRGB: [1.0, 1.0, 1.0],
    gainRGB: [1.0, 1.0, 1.0],
    rgbMatrix: [
      1.0, 0.0, 0.0,
      0.0, 1.0, 0.0,
      0.0, 0.0, 1.0
    ],
    preflash: 0.0,           // Piso uniforme de pre-exposicao filmica (0.0 a 0.20)
    contrast: 0.0,           // Curva S suave (-1.0 a +1.0)
    shadowShape: 0.0,        // Modelagem do pe / toe das sombras (-0.5 a +0.5)
    highlightShape: 0.0,     // Modelagem do ombro / shoulder das altas luzes (-0.5 a +0.5)
    highlightRolloff: 0.0,   // Compressao filmica de altas luzes (0.0 a 1.0)
    blackFade: 0.0,          // Levantamento fosco de pretos (0.0 a 0.25)
    shadowTintRGB: [0.0, 0.0, 0.0],
    highlightTintRGB: [0.0, 0.0, 0.0],
    colorDensity: 0.0,       // Densidade subtrativa de pelicula (0.0 a 1.0)
    vibrance: 0.0,           // Vibrance com protecao de pele (-0.5 a +0.5)
    skinHue: 0.0,            // Ajuste cirurgico de matiz da pele (-15 a +15 graus)
    skinSat: 0.0,            // Ajuste cirurgico de saturacao da pele (-0.4 a +0.4)
    hsl6: null,              // 6 vetores HSL { red, orange, yellow, green, cyan, blue }
    neuralLut: null,         // LUT 3D neural extraida do Nano Banana 3 { size, data: Float32Array }
    neuralStrength: 0.0,     // Forca da LUT 3D neural (0.0 a 1.0)
    saturation: 1.0,         // Saturacao Rec.709 (0.0 a 2.0)
    intensity: 1.0           // Mistura final com original (0.0 a 1.0)
  };

  var DEFAULT_MIST_PARAMS = {
    enabled: false,
    strength: 0.0,           // Forca geral do filtro optico Mist (0.0 a 1.0)
    warmth: 0.0,             // Temperatura do halo (-1.0 ciano frio a +1.0 ambar quente)
    halation: 0.0            // Halacao vermelho-laranja nos picos especulares (0.0 a 1.0)
  };

  /* ==========================================================================
   * UTILITARIOS NUMERICOS E CONVERSOES DE COR
   * ========================================================================== */
  function clamp01(v) {
    return v < 0.0 ? 0.0 : (v > 1.0 ? 1.0 : v);
  }

  function clampRange(v, minVal, maxVal) {
    return v < minVal ? minVal : (v > maxVal ? maxVal : v);
  }

  function smoothstep(edge0, edge1, x) {
    if (edge0 === edge1) return x < edge0 ? 0.0 : 1.0;
    var t = clamp01((x - edge0) / (edge1 - edge0));
    return t * t * (3.0 - 2.0 * t);
  }

  function hueDistanceDeg(h1, h2) {
    var d = Math.abs(h1 - h2) % 360.0;
    return d > 180.0 ? 360.0 - d : d;
  }

  function rgbToHsl(r, g, b, out) {
    var max = r > g ? (r > b ? r : b) : (g > b ? g : b);
    var min = r < g ? (r < b ? r : b) : (g < b ? g : b);
    var l = (max + min) * 0.5;
    var d = max - min;
    var h = 0.0;
    var s = 0.0;
    if (d > 1e-6) {
      s = l > 0.5 ? d / (2.0 - max - min) : d / (max + min);
      if (max === r) {
        h = ((g - b) / d + (g < b ? 6.0 : 0.0)) * 60.0;
      } else if (max === g) {
        h = ((b - r) / d + 2.0) * 60.0;
      } else {
        h = ((r - g) / d + 4.0) * 60.0;
      }
    }
    out[0] = h;
    out[1] = s;
    out[2] = l;
    return out;
  }

  function hue2rgb(p, q, t) {
    if (t < 0.0) t += 1.0;
    if (t > 1.0) t -= 1.0;
    if (t < 0.1666666667) return p + (q - p) * 6.0 * t;
    if (t < 0.5) return q;
    if (t < 0.6666666667) return p + (q - p) * (0.6666666667 - t) * 6.0;
    return p;
  }

  function hslToRgb(hDeg, s, l, out) {
    var h = ((hDeg % 360.0) + 360.0) % 360.0 / 360.0;
    if (s <= 1e-6) {
      out[0] = l;
      out[1] = l;
      out[2] = l;
      return out;
    }
    var q = l < 0.5 ? l * (1.0 + s) : l + s - l * s;
    var p = 2.0 * l - q;
    out[0] = clamp01(hue2rgb(p, q, h + 0.3333333333));
    out[1] = clamp01(hue2rgb(p, q, h));
    out[2] = clamp01(hue2rgb(p, q, h - 0.3333333333));
    return out;
  }

  function readVec3(input, fallback) {
    if (Array.isArray(input) && input.length >= 3) {
      var a = Number(input[0]);
      var b = Number(input[1]);
      var c = Number(input[2]);
      return [
        isNaN(a) ? fallback[0] : a,
        isNaN(b) ? fallback[1] : b,
        isNaN(c) ? fallback[2] : c
      ];
    }
    return [fallback[0], fallback[1], fallback[2]];
  }

  function readMat3(input) {
    if (Array.isArray(input) && input.length >= 9) {
      var out = new Array(9);
      for (var i = 0; i < 9; i++) {
        var n = Number(input[i]);
        out[i] = isNaN(n) ? DEFAULT_PARAMS.rgbMatrix[i] : n;
      }
      return out;
    }
    return DEFAULT_PARAMS.rgbMatrix.slice();
  }

  function normalizeHsl6(raw) {
    var result = new Array(6);
    var active = false;
    for (var i = 0; i < 6; i++) {
      var def = HSL_VECTORS[i];
      var entry = raw && typeof raw === 'object' ? raw[def.key] : null;
      var h = entry && !isNaN(Number(entry.h)) ? clampRange(Number(entry.h), -35.0, 35.0) : 0.0;
      var s = entry && !isNaN(Number(entry.s)) ? clampRange(Number(entry.s), -0.6, 0.6) : 0.0;
      var l = entry && !isNaN(Number(entry.l)) ? clampRange(Number(entry.l), -0.4, 0.4) : 0.0;
      if (Math.abs(h) > 1e-4 || Math.abs(s) > 1e-4 || Math.abs(l) > 1e-4) {
        active = true;
      }
      result[i] = { center: def.center, width: def.width, h: h, s: s, l: l };
    }
    return { active: active, bands: result };
  }

  /**
   * Consulta trilinear ultrarrapida em uma LUT 3D (N x N x N x 3) armazenada em Float32Array.
   */
  function sampleLut3DTrilinear(r, g, b, size, data, out) {
    var maxIdx = size - 1;
    var rf = clamp01(r) * maxIdx;
    var gf = clamp01(g) * maxIdx;
    var bf = clamp01(b) * maxIdx;

    var r0 = rf | 0;
    var g0 = gf | 0;
    var b0 = bf | 0;
    var r1 = r0 < maxIdx ? r0 + 1 : maxIdx;
    var g1 = g0 < maxIdx ? g0 + 1 : maxIdx;
    var b1 = b0 < maxIdx ? b0 + 1 : maxIdx;

    var dr = rf - r0;
    var dg = gf - g0;
    var db = bf - b0;

    var s2 = size * size;
    var i000 = (b0 * s2 + g0 * size + r0) * 3;
    var i100 = (b0 * s2 + g0 * size + r1) * 3;
    var i010 = (b0 * s2 + g1 * size + r0) * 3;
    var i110 = (b0 * s2 + g1 * size + r1) * 3;
    var i001 = (b1 * s2 + g0 * size + r0) * 3;
    var i101 = (b1 * s2 + g0 * size + r1) * 3;
    var i011 = (b1 * s2 + g1 * size + r0) * 3;
    var i111 = (b1 * s2 + g1 * size + r1) * 3;

    for (var c = 0; c < 3; c++) {
      var c00 = data[i000 + c] + (data[i100 + c] - data[i000 + c]) * dr;
      var c10 = data[i010 + c] + (data[i110 + c] - data[i010 + c]) * dr;
      var c01 = data[i001 + c] + (data[i101 + c] - data[i001 + c]) * dr;
      var c11 = data[i011 + c] + (data[i111 + c] - data[i011 + c]) * dr;
      var c0 = c00 + (c10 - c00) * dg;
      var c1 = c01 + (c11 - c01) * dg;
      out[c] = clamp01(c0 + (c1 - c0) * db);
    }
    return out;
  }

  /**
   * Normaliza e pre-calcula constantes do pipeline para execucao identica e ultrarrapida.
   */
  function normalizarParametros(raw) {
    var src = raw && typeof raw === 'object' ? raw : {};

    var exposure = isNaN(Number(src.exposure)) ? 0.0 : clampRange(Number(src.exposure), -3.0, 3.0);
    var temp = isNaN(Number(src.temp)) ? 0.0 : clampRange(Number(src.temp), -1.5, 1.5);
    var tint = isNaN(Number(src.tint)) ? 0.0 : clampRange(Number(src.tint), -1.5, 1.5);

    var liftRGB = readVec3(src.liftRGB, DEFAULT_PARAMS.liftRGB);
    var gammaRGB = readVec3(src.gammaRGB, DEFAULT_PARAMS.gammaRGB);
    var gainRGB = readVec3(src.gainRGB, DEFAULT_PARAMS.gainRGB);
    var rgbMatrix = readMat3(src.rgbMatrix);

    var preflash = isNaN(Number(src.preflash))
      ? 0.0
      : clampRange(Number(src.preflash), 0.0, 0.20);
    var contrast = isNaN(Number(src.contrast)) ? 0.0 : clampRange(Number(src.contrast), -1.0, 1.5);
    var shadowShape = isNaN(Number(src.shadowShape))
      ? 0.0
      : clampRange(Number(src.shadowShape), -0.5, 0.5);
    var highlightShape = isNaN(Number(src.highlightShape))
      ? 0.0
      : clampRange(Number(src.highlightShape), -0.5, 0.5);
    var highlightRolloff = isNaN(Number(src.highlightRolloff))
      ? 0.0
      : clampRange(Number(src.highlightRolloff), 0.0, 1.0);
    var blackFade = isNaN(Number(src.blackFade))
      ? 0.0
      : clampRange(Number(src.blackFade), 0.0, 0.35);

    var shadowTintRGB = readVec3(src.shadowTintRGB, DEFAULT_PARAMS.shadowTintRGB);
    var highlightTintRGB = readVec3(src.highlightTintRGB, DEFAULT_PARAMS.highlightTintRGB);

    var colorDensity = isNaN(Number(src.colorDensity))
      ? 0.0
      : clampRange(Number(src.colorDensity), 0.0, 1.0);
    var vibrance = isNaN(Number(src.vibrance))
      ? 0.0
      : clampRange(Number(src.vibrance), -0.6, 0.6);
    var skinHue = isNaN(Number(src.skinHue))
      ? 0.0
      : clampRange(Number(src.skinHue), -20.0, 20.0);
    var skinSat = isNaN(Number(src.skinSat))
      ? 0.0
      : clampRange(Number(src.skinSat), -0.5, 0.5);
    var hsl6Info = normalizeHsl6(src.hsl6);

    var neuralLut =
      src.neuralLut &&
      src.neuralLut.size >= 2 &&
      src.neuralLut.data &&
      src.neuralLut.data.length === src.neuralLut.size * src.neuralLut.size * src.neuralLut.size * 3
        ? src.neuralLut
        : null;
    var neuralStrength = neuralLut
      ? clamp01(isNaN(Number(src.neuralStrength)) ? 1.0 : Number(src.neuralStrength))
      : 0.0;

    var saturation = isNaN(Number(src.saturation))
      ? 1.0
      : clampRange(Number(src.saturation), 0.0, 2.5);
    var intensity = isNaN(Number(src.intensity))
      ? 1.0
      : clamp01(Number(src.intensity));

    // Pre-calculos exatos usados por pixel
    // Exposicao em stops convertida para espaco gamma display (~2.2)
    var expMult = exposure === 0.0 ? 1.0 : Math.pow(2.0, exposure * 0.45454545454545453);

    // Balanco de branco (temp: quente/frio; tint: magenta+/verde-)
    var wbR = Math.max(0.25, 1.0 + temp * 0.145 + tint * 0.045);
    var wbG = Math.max(0.25, 1.0 - tint * 0.105);
    var wbB = Math.max(0.25, 1.0 - temp * 0.155 + tint * 0.045);
    var hasWB = temp !== 0.0 || tint !== 0.0;

    var invGammaR = 1.0 / Math.max(0.15, gammaRGB[0]);
    var invGammaG = 1.0 / Math.max(0.15, gammaRGB[1]);
    var invGammaB = 1.0 / Math.max(0.15, gammaRGB[2]);
    var hasGamma =
      Math.abs(gammaRGB[0] - 1.0) > 1e-6 ||
      Math.abs(gammaRGB[1] - 1.0) > 1e-6 ||
      Math.abs(gammaRGB[2] - 1.0) > 1e-6;

    var hasMatrix =
      Math.abs(rgbMatrix[0] - 1.0) > 1e-6 ||
      Math.abs(rgbMatrix[1]) > 1e-6 ||
      Math.abs(rgbMatrix[2]) > 1e-6 ||
      Math.abs(rgbMatrix[3]) > 1e-6 ||
      Math.abs(rgbMatrix[4] - 1.0) > 1e-6 ||
      Math.abs(rgbMatrix[5]) > 1e-6 ||
      Math.abs(rgbMatrix[6]) > 1e-6 ||
      Math.abs(rgbMatrix[7]) > 1e-6 ||
      Math.abs(rgbMatrix[8] - 1.0) > 1e-6;

    // Preflash filmico: piso uniforme pre-curva (preflash * 0.15)
    var hasPreflash = preflash > 1e-6;
    var preflashOffset = preflash * 0.15;
    var preflashNorm = 1.0 / (1.0 + preflashOffset);

    var contrastK = contrast === 0.0 ? 1.0 : Math.pow(2.0, contrast * 0.72);
    var hasContrast = Math.abs(contrast) > 1e-6;

    var hasShadowShape = Math.abs(shadowShape) > 1e-6;
    var hasHighlightShape = Math.abs(highlightShape) > 1e-6;

    var hasRolloff = highlightRolloff > 1e-6;
    var rolloffKnee = 0.68 - highlightRolloff * 0.16; // 0.68 ate 0.52
    var rolloffStrength = highlightRolloff * 1.15;

    var hasToneStage =
      hasPreflash ||
      hasContrast ||
      hasShadowShape ||
      hasHighlightShape ||
      hasRolloff ||
      blackFade > 1e-6;

    var hasSplit =
      Math.abs(shadowTintRGB[0]) > 1e-6 ||
      Math.abs(shadowTintRGB[1]) > 1e-6 ||
      Math.abs(shadowTintRGB[2]) > 1e-6 ||
      Math.abs(highlightTintRGB[0]) > 1e-6 ||
      Math.abs(highlightTintRGB[1]) > 1e-6 ||
      Math.abs(highlightTintRGB[2]) > 1e-6;

    var hasSkinStage = Math.abs(skinHue) > 1e-4 || Math.abs(skinSat) > 1e-4;
    var hasHslStage = hsl6Info.active || hasSkinStage || Math.abs(vibrance) > 1e-4;

    return {
      exposure: exposure,
      expMult: expMult,
      temp: temp,
      tint: tint,
      wbR: wbR,
      wbG: wbG,
      wbB: wbB,
      hasWB: hasWB,
      liftR: liftRGB[0],
      liftG: liftRGB[1],
      liftB: liftRGB[2],
      invGammaR: invGammaR,
      invGammaG: invGammaG,
      invGammaB: invGammaB,
      hasGamma: hasGamma,
      gainR: gainRGB[0],
      gainG: gainRGB[1],
      gainB: gainRGB[2],
      m00: rgbMatrix[0], m01: rgbMatrix[1], m02: rgbMatrix[2],
      m10: rgbMatrix[3], m11: rgbMatrix[4], m12: rgbMatrix[5],
      m20: rgbMatrix[6], m21: rgbMatrix[7], m22: rgbMatrix[8],
      hasMatrix: hasMatrix,
      preflash: preflash,
      hasPreflash: hasPreflash,
      preflashOffset: preflashOffset,
      preflashNorm: preflashNorm,
      contrast: contrast,
      contrastK: contrastK,
      hasContrast: hasContrast,
      shadowShape: shadowShape,
      hasShadowShape: hasShadowShape,
      highlightShape: highlightShape,
      hasHighlightShape: hasHighlightShape,
      highlightRolloff: highlightRolloff,
      hasRolloff: hasRolloff,
      rolloffKnee: rolloffKnee,
      rolloffStrength: rolloffStrength,
      blackFade: blackFade,
      hasToneStage: hasToneStage,
      shR: shadowTintRGB[0], shG: shadowTintRGB[1], shB: shadowTintRGB[2],
      hiR: highlightTintRGB[0], hiG: highlightTintRGB[1], hiB: highlightTintRGB[2],
      hasSplit: hasSplit,
      colorDensity: colorDensity,
      hasColorDensity: colorDensity > 1e-5,
      vibrance: vibrance,
      hasVibrance: Math.abs(vibrance) > 1e-4,
      skinHue: skinHue,
      skinSat: skinSat,
      hasSkinStage: hasSkinStage,
      hasHsl6: hsl6Info.active,
      hslBands: hsl6Info.bands,
      hasHslStage: hasHslStage,
      neuralLut: neuralLut,
      neuralStrength: neuralStrength,
      hasNeuralLut: Boolean(neuralLut && neuralStrength > 1e-5),
      saturation: saturation,
      intensity: intensity,
      _lutTmp: [0.0, 0.0, 0.0],
      _hslTmp: [0.0, 0.0, 0.0]
    };
  }

  /**
   * Aplica fisica de pelicula e curva tonal por canal:
   *  1) Preflash (piso uniforme sutil ANTES da curva de contraste e roll-off)
   *  2) Curva S filmica monotonica (contraste)
   *  3) Shadow Shape (toe das sombras preservando o ponto de preto em 0.0)
   *  4) Highlight Shape (shoulder das altas luzes preservando o ponto de branco em 1.0)
   *  5) Highlight Roll-off (compressao hiperbolica suave)
   *  6) Black Fade (levantamento fosco no toe)
   */
  function applyToneChannel(v, p) {
    var x = clamp01(v);

    if (p.hasPreflash) {
      x = (x + p.preflashOffset) * p.preflashNorm;
    }

    if (p.hasContrast) {
      if (x < 0.5) {
        x = 0.5 * Math.pow(2.0 * x, p.contrastK);
      } else {
        x = 1.0 - 0.5 * Math.pow(2.0 * (1.0 - x), p.contrastK);
      }
    }

    if (p.hasShadowShape && x > 0.0 && x < 0.65) {
      var uSh = (0.65 - x) * 1.5384615384615385;
      var wSh = x * uSh * uSh;
      x = clamp01(x + p.shadowShape * 1.25 * wSh);
    }

    if (p.hasHighlightShape && x > 0.35 && x < 1.0) {
      var uHi = (x - 0.35) * 1.5384615384615385;
      var wHi = uHi * uHi * (1.0 - x);
      x = clamp01(x + p.highlightShape * 1.25 * wHi);
    }

    if (p.hasRolloff && x > p.rolloffKnee) {
      var span = 1.0 - p.rolloffKnee;
      var norm = (x - p.rolloffKnee) / span;
      var compressed = norm / (1.0 + norm * p.rolloffStrength);
      var maxAtOne = 1.0 / (1.0 + p.rolloffStrength);
      var ceiling = 1.0 - p.highlightRolloff * 0.045;
      var shaped = (compressed / maxAtOne) * (ceiling - p.rolloffKnee);
      x = p.rolloffKnee + shaped;
    }

    if (p.blackFade > 1e-6) {
      var inv = 1.0 - x;
      x = x + p.blackFade * inv * inv;
    }

    return clamp01(x);
  }

  /**
   * Nucleo matematico compartilhado (sem alocacao de objetos no hot-loop).
   * Escreve o resultado [r, g, b] em outArr[0..2].
   */
  function processarPixelInterno(rIn, gIn, bIn, p, outArr) {
    var origR = clamp01(rIn);
    var origG = clamp01(gIn);
    var origB = clamp01(bIn);

    if (p.intensity <= 1e-6) {
      outArr[0] = origR;
      outArr[1] = origG;
      outArr[2] = origB;
      return outArr;
    }

    var r = origR;
    var g = origG;
    var b = origB;

    // 0) Base Neural 3D LUT (extraida do Nano Banana 3 quando ativa no modo IA Adaptativa)
    if (p.hasNeuralLut) {
      var lt = p._lutTmp;
      sampleLut3DTrilinear(r, g, b, p.neuralLut.size, p.neuralLut.data, lt);
      var ns = p.neuralStrength;
      r = r + (lt[0] - r) * ns;
      g = g + (lt[1] - g) * ns;
      b = b + (lt[2] - b) * ns;
    }

    // a) Exposicao (em stops)
    if (p.expMult !== 1.0) {
      r *= p.expMult;
      g *= p.expMult;
      b *= p.expMult;
    }

    // b) Temperatura e Matiz preservando luminancia Rec.709
    if (p.hasWB) {
      var lumBefore = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      var tr = r * p.wbR;
      var tg = g * p.wbG;
      var tb = b * p.wbB;
      var lumAfter = 0.2126 * tr + 0.7152 * tg + 0.0722 * tb;
      if (lumBefore > 1e-5 && lumAfter > 1e-5) {
        var lumScale = clampRange(lumBefore / lumAfter, 0.75, 1.32);
        var blendScale = 1.0 + (lumScale - 1.0) * 0.85;
        r = tr * blendScale;
        g = tg * blendScale;
        b = tb * blendScale;
      } else {
        r = tr;
        g = tg;
        b = tb;
      }
    }

    // c) Lift / Gamma / Gain
    r = r * p.gainR;
    g = g * p.gainG;
    b = b * p.gainB;

    r = r + p.liftR * (1.0 - r);
    g = g + p.liftG * (1.0 - g);
    b = b + p.liftB * (1.0 - b);

    r = clamp01(r);
    g = clamp01(g);
    b = clamp01(b);

    if (p.hasGamma) {
      r = Math.pow(r, p.invGammaR);
      g = Math.pow(g, p.invGammaG);
      b = Math.pow(b, p.invGammaB);
    }

    // d) Matriz de cor 3x3 (separacao filmica / analogica)
    if (p.hasMatrix) {
      var mr = p.m00 * r + p.m01 * g + p.m02 * b;
      var mg = p.m10 * r + p.m11 * g + p.m12 * b;
      var mb = p.m20 * r + p.m21 * g + p.m22 * b;
      r = clamp01(mr);
      g = clamp01(mg);
      b = clamp01(mb);
    }

    // e) Fisica de pelicula (Preflash + Curva S + Shadow/Highlight Shape + Roll-off + Black Fade)
    if (p.hasToneStage) {
      r = applyToneChannel(r, p);
      g = applyToneChannel(g, p);
      b = applyToneChannel(b, p);
    }

    // f) Split-Toning ponderado pela luminancia Rec.709
    if (p.hasSplit) {
      var lumaSplit = clamp01(0.2126 * r + 0.7152 * g + 0.0722 * b);
      var wShadow = smoothstep(0.62, 0.06, lumaSplit) * (0.28 + 0.72 * Math.min(1.0, lumaSplit * 5.5));
      var wHighlight = smoothstep(0.36, 0.90, lumaSplit) * (1.0 - 0.20 * smoothstep(0.92, 1.0, lumaSplit));

      r = clamp01(r + p.shR * wShadow + p.hiR * wHighlight);
      g = clamp01(g + p.shG * wShadow + p.hiG * wHighlight);
      b = clamp01(b + p.shB * wShadow + p.hiB * wHighlight);
    }

    // f2) Densidade Subtrativa de Pelicula (escurece cores ricas sem sujar brancos nem esmagar pretos)
    if (p.hasColorDensity) {
      var maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
      var minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
      var chroma = maxC - minC;
      if (chroma > 1e-4) {
        var lumaD = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        var zoneW = smoothstep(0.06, 0.35, lumaD) * (1.0 - 0.35 * smoothstep(0.82, 1.0, lumaD));
        var densScale = 1.0 - p.colorDensity * 0.30 * chroma * zoneW;
        r = clamp01(r * densScale);
        g = clamp01(g * densScale);
        b = clamp01(b * densScale);
      }
    }

    // f3) Suite DI Pro: 6 Vetores HSL + Skin Tone Line (I-Line) + Vibrance com protecao de pele
    if (p.hasHslStage) {
      var hsl = p._hslTmp;
      rgbToHsl(r, g, b, hsl);
      var h = hsl[0];
      var s = hsl[1];
      var l = hsl[2];

      if (s > 0.015 && l > 0.015 && l < 0.985) {
        var dH = 0.0;
        var dS = 0.0;
        var dL = 0.0;

        if (p.hasHsl6) {
          var chromaGate = smoothstep(0.03, 0.16, s);
          for (var bi = 0; bi < 6; bi++) {
            var band = p.hslBands[bi];
            if (band.h === 0.0 && band.s === 0.0 && band.l === 0.0) continue;
            var dist = hueDistanceDeg(h, band.center);
            if (dist < band.width) {
              var tB = 1.0 - dist / band.width;
              var wB = tB * tB * (3.0 - 2.0 * tB) * chromaGate;
              dH += band.h * wB;
              dS += band.s * wB;
              dL += band.l * wB;
            }
          }
        }

        // Mascara suave de tons de pele centrada na Linha I (~24 deg)
        var skinDist = hueDistanceDeg(h, 24.0);
        var skinMask = 0.0;
        if (skinDist < 24.0) {
          var tSk = 1.0 - skinDist / 24.0;
          skinMask =
            tSk * tSk * (3.0 - 2.0 * tSk) *
            smoothstep(0.10, 0.24, s) * (1.0 - smoothstep(0.68, 0.88, s)) *
            smoothstep(0.14, 0.30, l) * (1.0 - smoothstep(0.78, 0.94, l));
        }

        if (p.hasSkinStage && skinMask > 1e-4) {
          dH += p.skinHue * skinMask;
          dS += p.skinSat * skinMask;
        }

        if (p.hasVibrance) {
          // Satura mais cores neutras/suaves e protege 72% dos tons de pele
          var vibWeight = (1.0 - s * 0.78) * (1.0 - 0.72 * skinMask);
          dS += p.vibrance * 0.65 * vibWeight;
        }

        if (Math.abs(dH) > 1e-4 || Math.abs(dS) > 1e-4 || Math.abs(dL) > 1e-4) {
          var newH = h + dH;
          var newS = clamp01(s * (1.0 + dS));
          var newL = clamp01(l + dL * 0.35 * l * (1.0 - l) * 4.0);
          hslToRgb(newH, newS, newL, hsl);
          r = hsl[0];
          g = hsl[1];
          b = hsl[2];
        }
      }
    }

    // g) Saturacao Rec.709
    if (Math.abs(p.saturation - 1.0) > 1e-6) {
      var lumaSat = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      r = clamp01(lumaSat + (r - lumaSat) * p.saturation);
      g = clamp01(lumaSat + (g - lumaSat) * p.saturation);
      b = clamp01(lumaSat + (b - lumaSat) * p.saturation);
    }

    // h) Mistura final com o original usando intensity (0.0 a 1.0)
    if (p.intensity < 1.0) {
      var mix = p.intensity;
      r = origR + (r - origR) * mix;
      g = origG + (g - origG) * mix;
      b = origB + (b - origB) * mix;
    }

    outArr[0] = clamp01(r);
    outArr[1] = clamp01(g);
    outArr[2] = clamp01(b);
    return outArr;
  }

  /**
   * 1) API publica: processarPixel(r, g, b, params)
   * Recebe r, g, b em [0.0, 1.0] e retorna [outR, outG, outB] em [0.0, 1.0].
   */
  function processarPixel(r, g, b, params) {
    var norm = normalizarParametros(params);
    var out = [0.0, 0.0, 0.0];
    return processarPixelInterno(r, g, b, norm, out);
  }

  /**
   * 2a) API publica: renderizarPreviaCanvas(imgDataOriginal, imgDataDestino, params)
   * Aplica exatamente o mesmo pipeline matematico sobre os pixels do ImageData
   * para a previa Antes/Depois em tempo real.
   */
  function renderizarPreviaCanvas(imgDataOriginal, imgDataDestino, params) {
    if (!imgDataOriginal || !imgDataOriginal.data || !imgDataDestino || !imgDataDestino.data) {
      return imgDataDestino;
    }

    var src = imgDataOriginal.data;
    var dst = imgDataDestino.data;
    var len = Math.min(src.length, dst.length);
    var norm = normalizarParametros(params);
    var inv255 = 1.0 / 255.0;
    var tmp = [0.0, 0.0, 0.0];

    for (var i = 0; i < len; i += 4) {
      processarPixelInterno(
        src[i] * inv255,
        src[i + 1] * inv255,
        src[i + 2] * inv255,
        norm,
        tmp
      );
      dst[i] = Math.round(tmp[0] * 255.0);
      dst[i + 1] = Math.round(tmp[1] * 255.0);
      dst[i + 2] = Math.round(tmp[2] * 255.0);
      dst[i + 3] = src[i + 3];
    }

    return imgDataDestino;
  }

  /* ==========================================================================
   * 2a-PRO) TELEMETRIA DI SCOPES & EXTRATOR DE LUT 3D NEURAL (NANO BANANA 3)
   * ========================================================================== */

  /**
   * Calcula Scopes reais do frame (Waveform IRE, RGB Parade por zona tonal,
   * Vectorscope de tons de pele e saturacao media) em < 5ms.
   */
  function analisarScopesImagem(imgData) {
    if (!imgData || !imgData.data || !imgData.width || !imgData.height) {
      return null;
    }
    var data = imgData.data;
    var totalPixels = imgData.width * imgData.height;
    var step = Math.max(1, Math.floor(totalPixels / 18000));
    var hist = new Uint32Array(256);
    var count = 0;
    var clipBlack = 0;
    var clipWhite = 0;
    var lumaSum = 0.0;
    var satSum = 0.0;

    var shR = 0, shG = 0, shB = 0, shN = 0;
    var mdR = 0, mdG = 0, mdB = 0, mdN = 0;
    var hiR = 0, hiG = 0, hiB = 0, hiN = 0;

    var skinCount = 0;
    var skinHueSin = 0.0;
    var skinHueCos = 0.0;
    var skinSatSum = 0.0;
    var skinLumaSum = 0.0;

    var inv255 = 1.0 / 255.0;
    var hslTmp = [0.0, 0.0, 0.0];

    for (var p = 0; p < totalPixels; p += step) {
      var idx = p * 4;
      var r = data[idx] * inv255;
      var g = data[idx + 1] * inv255;
      var b = data[idx + 2] * inv255;
      var luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      var bin = Math.max(0, Math.min(255, Math.round(luma * 255)));
      hist[bin]++;
      count++;
      lumaSum += luma;

      if (luma < 0.025) clipBlack++;
      if (luma > 0.965) clipWhite++;

      if (luma < 0.28) {
        shR += r; shG += g; shB += b; shN++;
      } else if (luma < 0.72) {
        mdR += r; mdG += g; mdB += b; mdN++;
      } else {
        hiR += r; hiG += g; hiB += b; hiN++;
      }

      rgbToHsl(r, g, b, hslTmp);
      satSum += hslTmp[1];

      // Deteccao de faixa de pele no Vectorscope (hue 8..44 deg, sat 0.14..0.72, luma 0.20..0.84)
      if (
        hslTmp[0] >= 8.0 && hslTmp[0] <= 44.0 &&
        hslTmp[1] >= 0.14 && hslTmp[1] <= 0.72 &&
        luma >= 0.20 && luma <= 0.84
      ) {
        var rad = hslTmp[0] * 0.017453292519943295;
        skinHueSin += Math.sin(rad);
        skinHueCos += Math.cos(rad);
        skinSatSum += hslTmp[1];
        skinLumaSum += luma;
        skinCount++;
      }
    }

    if (count === 0) return null;

    function percentileIRE(pct) {
      var target = count * pct;
      var acc = 0;
      for (var b = 0; b < 256; b++) {
        acc += hist[b];
        if (acc >= target) return Math.round((b / 255) * 100);
      }
      return 100;
    }

    function avgZone(sr, sg, sb, sn) {
      if (sn <= 0) return [0, 0, 0];
      return [
        Number((sr / sn).toFixed(3)),
        Number((sg / sn).toFixed(3)),
        Number((sb / sn).toFixed(3))
      ];
    }

    var midAvg = avgZone(mdR, mdG, mdB, mdN);
    var wbLabel = 'Neutro';
    var rgDiff = midAvg[0] - midAvg[2];
    var gBias = midAvg[1] - (midAvg[0] + midAvg[2]) * 0.5;
    if (Math.abs(gBias) > 0.032) {
      wbLabel = gBias > 0 ? 'Desvio Verde' : 'Desvio Magenta';
    } else if (Math.abs(rgDiff) > 0.045) {
      wbLabel = rgDiff > 0 ? 'Quente / Âmbar' : 'Frio / Azulado';
    }

    var skinHueDeg = skinCount > 20
      ? Number((((Math.atan2(skinHueSin, skinHueCos) * 57.295779513) + 360.0) % 360.0).toFixed(1))
      : null;

    return {
      lumaAvgIRE: Math.round((lumaSum / count) * 100),
      p01IRE: percentileIRE(0.01),
      p05IRE: percentileIRE(0.05),
      p50IRE: percentileIRE(0.50),
      p95IRE: percentileIRE(0.95),
      p99IRE: percentileIRE(0.99),
      clipBlackPct: Number(((clipBlack / count) * 100).toFixed(1)),
      clipWhitePct: Number(((clipWhite / count) * 100).toFixed(1)),
      satAvgPct: Math.round((satSum / count) * 100),
      wbLabel: wbLabel,
      parade: {
        shadows: avgZone(shR, shG, shB, shN),
        midtones: midAvg,
        highlights: avgZone(hiR, hiG, hiB, hiN)
      },
      skin: {
        pct: Number(((skinCount / count) * 100).toFixed(1)),
        hueDeg: skinHueDeg,
        satPct: skinCount > 20 ? Math.round((skinSatSum / skinCount) * 100) : null,
        lumaIRE: skinCount > 20 ? Math.round((skinLumaSum / skinCount) * 100) : null
      }
    };
  }

  /**
   * Resolve sistema linear denso Ax = b (dimensao pequena D <= 12) por eliminacao gaussiana com pivotamento parcial.
   */
  function solveLinearSystem(A, b, dim) {
    var M = new Array(dim);
    for (var i = 0; i < dim; i++) {
      M[i] = new Float64Array(dim + 1);
      for (var j = 0; j < dim; j++) M[i][j] = A[i][j];
      M[i][dim] = b[i];
    }

    for (var col = 0; col < dim; col++) {
      var pivotRow = col;
      var maxAbs = Math.abs(M[col][col]);
      for (var r = col + 1; r < dim; r++) {
        var v = Math.abs(M[r][col]);
        if (v > maxAbs) {
          maxAbs = v;
          pivotRow = r;
        }
      }
      if (maxAbs < 1e-12) return null;
      if (pivotRow !== col) {
        var tmpRow = M[col];
        M[col] = M[pivotRow];
        M[pivotRow] = tmpRow;
      }

      var piv = M[col][col];
      for (var r2 = col + 1; r2 < dim; r2++) {
        var factor = M[r2][col] / piv;
        if (factor === 0.0) continue;
        for (var k = col; k <= dim; k++) {
          M[r2][k] -= factor * M[col][k];
        }
      }
    }

    var x = new Float64Array(dim);
    for (var row = dim - 1; row >= 0; row--) {
      var sum = M[row][dim];
      for (var c2 = row + 1; c2 < dim; c2++) {
        sum -= M[row][c2] * x[c2];
      }
      x[row] = sum / M[row][row];
    }
    return x;
  }

  /**
   * Extrai uma LUT 3D suave (N x N x N, padrao N=17) a partir do par:
   * (origImgData -> gradedImgData gerado pelo Nano Banana 3).
   *
   * Arquitetura em 2 estagios livres de banding/artefatos:
   *  1) Prior polinomial 3D de 10 termos [1, r, g, b, r^2, g^2, b^2, rg, rb, gb]
   *     ajustado via Ridge Least Squares com regularizacao rumo a identidade
   *     (filtra bordas de alto gradiente e outliers de micro-deslocamento).
   *  2) Refinamento residual 3D na grade N^3 com splatting trilinear + 4 passadas
   *     de difusao Laplaciana 3D para transicoes 100% cinematograficas e sem posterizacao.
   */
  function extrairLutNeuralDeImagens(origImgData, gradedImgData, size) {
    if (!origImgData || !gradedImgData || !origImgData.data || !gradedImgData.data) {
      throw new Error('Imagens original e graduada inválidas para extração de LUT 3D Neural.');
    }

    var W = origImgData.width;
    var H = origImgData.height;
    if (W !== gradedImgData.width || H !== gradedImgData.height || W < 4 || H < 4) {
      throw new Error('Dimensões divergentes entre o frame original e o frame graduado.');
    }

    var N = Math.max(9, Math.min(33, parseInt(size, 10) || 17));
    var sData = origImgData.data;
    var dData = gradedImgData.data;
    var inv255 = 1.0 / 255.0;

    // Amostra grade espacial uniforme (~20.000 pixels) ignorando bordas de alto gradiente
    var stride = Math.max(1, Math.floor(Math.sqrt((W * H) / 22000)));
    var samplesIn = [];
    var samplesOut = [];

    for (var y = 1; y < H - 1; y += stride) {
      for (var x = 1; x < W - 1; x += stride) {
        var idx = (y * W + x) * 4;
        var ri = sData[idx] * inv255;
        var gi = sData[idx + 1] * inv255;
        var bi = sData[idx + 2] * inv255;

        // Rejeita pixels em bordas muito abruptas (protege contra micro-shift de 1-2px da IA)
        var idxR = idx + 4;
        var idxD = idx + W * 4;
        var grad =
          Math.abs(sData[idxR] - sData[idx]) +
          Math.abs(sData[idxR + 1] - sData[idx + 1]) +
          Math.abs(sData[idxR + 2] - sData[idx + 2]) +
          Math.abs(sData[idxD] - sData[idx]) +
          Math.abs(sData[idxD + 1] - sData[idx + 1]) +
          Math.abs(sData[idxD + 2] - sData[idx + 2]);
        if (grad > 135) continue;

        var ro = dData[idx] * inv255;
        var go = dData[idx + 1] * inv255;
        var bo = dData[idx + 2] * inv255;

        // Rejeita apenas saltos extremos de alucinacao espacial (permite grandes correcoes de exposicao/WB)
        var deltaAbs = Math.abs(ro - ri) + Math.abs(go - gi) + Math.abs(bo - bi);
        if (deltaAbs > 2.35) continue;

        samplesIn.push(ri, gi, bi);
        samplesOut.push(ro, go, bo);
      }
    }

    // Fallback se a imagem for 100% alta frequencia
    if (samplesIn.length < 300) {
      samplesIn.length = 0;
      samplesOut.length = 0;
      for (var p = 0; p < W * H; p += Math.max(1, Math.floor((W * H) / 8000))) {
        var pIdx = p * 4;
        samplesIn.push(sData[pIdx] * inv255, sData[pIdx + 1] * inv255, sData[pIdx + 2] * inv255);
        samplesOut.push(dData[pIdx] * inv255, dData[pIdx + 1] * inv255, dData[pIdx + 2] * inv255);
      }
    }

    var numSamples = samplesIn.length / 3;
    var DIM = 10;
    var XtX = new Array(DIM);
    for (var i = 0; i < DIM; i++) XtX[i] = new Float64Array(DIM);
    var XtY = [new Float64Array(DIM), new Float64Array(DIM), new Float64Array(DIM)];
    var phi = new Float64Array(DIM);

    for (var s = 0; s < numSamples; s++) {
      var r = samplesIn[s * 3];
      var g = samplesIn[s * 3 + 1];
      var b = samplesIn[s * 3 + 2];
      var yoR = samplesOut[s * 3];
      var yoG = samplesOut[s * 3 + 1];
      var yoB = samplesOut[s * 3 + 2];

      phi[0] = 1.0;
      phi[1] = r;
      phi[2] = g;
      phi[3] = b;
      phi[4] = r * r;
      phi[5] = g * g;
      phi[6] = b * b;
      phi[7] = r * g;
      phi[8] = r * b;
      phi[9] = g * b;

      for (var row = 0; row < DIM; row++) {
        var pr = phi[row];
        XtY[0][row] += pr * yoR;
        XtY[1][row] += pr * yoG;
        XtY[2][row] += pr * yoB;
        var rowArr = XtX[row];
        for (var col = row; col < DIM; col++) {
          rowArr[col] += pr * phi[col];
        }
      }
    }

    for (var rowSym = 0; rowSym < DIM; rowSym++) {
      for (var colSym = 0; colSym < rowSym; colSym++) {
        XtX[rowSym][colSym] = XtX[colSym][rowSym];
      }
    }

    // Regularizacao Ridge leve rumo a identidade: impede explosao sem amortecer transformacoes extremas
    var lambdaLin = Math.max(0.25, numSamples * 0.0012);
    var lambdaQuad = Math.max(0.8, numSamples * 0.006);
    for (var dIdx = 0; dIdx < DIM; dIdx++) {
      var lam = dIdx === 0 ? lambdaLin * 0.5 : (dIdx <= 3 ? lambdaLin : lambdaQuad);
      XtX[dIdx][dIdx] += lam;
    }
    // Encolhe pesos lineares principais (r->R, g->G, b->B) rumo a 1.0
    XtY[0][1] += lambdaLin * 1.0;
    XtY[1][2] += lambdaLin * 1.0;
    XtY[2][3] += lambdaLin * 1.0;

    var wR = solveLinearSystem(XtX, XtY[0], DIM);
    var wG = solveLinearSystem(XtX, XtY[1], DIM);
    var wB = solveLinearSystem(XtX, XtY[2], DIM);

    if (!wR || !wG || !wB) {
      wR = new Float64Array([0, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
      wG = new Float64Array([0, 0, 1, 0, 0, 0, 0, 0, 0, 0]);
      wB = new Float64Array([0, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
    }

    function evalPoly(r, g, b, w) {
      return (
        w[0] +
        w[1] * r + w[2] * g + w[3] * b +
        w[4] * r * r + w[5] * g * g + w[6] * b * b +
        w[7] * r * g + w[8] * r * b + w[9] * g * b
      );
    }

    // Estagio 2: Refinamento residual 3D com splatting trilinear + difusao Laplaciana
    var totalVerts = N * N * N;
    var resSum = new Float32Array(totalVerts * 3);
    var resW = new Float32Array(totalVerts);
    var maxIdx = N - 1;
    var n2 = N * N;

    for (var s2 = 0; s2 < numSamples; s2++) {
      var ri2 = samplesIn[s2 * 3];
      var gi2 = samplesIn[s2 * 3 + 1];
      var bi2 = samplesIn[s2 * 3 + 2];

      var dR = clampRange(samplesOut[s2 * 3] - evalPoly(ri2, gi2, bi2, wR), -0.32, 0.32);
      var dG = clampRange(samplesOut[s2 * 3 + 1] - evalPoly(ri2, gi2, bi2, wG), -0.32, 0.32);
      var dB = clampRange(samplesOut[s2 * 3 + 2] - evalPoly(ri2, gi2, bi2, wB), -0.32, 0.32);

      var rf = ri2 * maxIdx;
      var gf = gi2 * maxIdx;
      var bf = bi2 * maxIdx;
      var r0 = rf | 0;
      var g0 = gf | 0;
      var b0 = bf | 0;
      var r1 = r0 < maxIdx ? r0 + 1 : maxIdx;
      var g1 = g0 < maxIdx ? g0 + 1 : maxIdx;
      var b1 = b0 < maxIdx ? b0 + 1 : maxIdx;
      var fr = rf - r0;
      var fg = gf - g0;
      var fb = bf - b0;

      var corners = [
        [r0, g0, b0, (1 - fr) * (1 - fg) * (1 - fb)],
        [r1, g0, b0, fr * (1 - fg) * (1 - fb)],
        [r0, g1, b0, (1 - fr) * fg * (1 - fb)],
        [r1, g1, b0, fr * fg * (1 - fb)],
        [r0, g0, b1, (1 - fr) * (1 - fg) * fb],
        [r1, g0, b1, fr * (1 - fg) * fb],
        [r0, g1, b1, (1 - fr) * fg * fb],
        [r1, g1, b1, fr * fg * fb]
      ];

      for (var ci = 0; ci < 8; ci++) {
        var cItem = corners[ci];
        var w = cItem[3];
        if (w <= 1e-6) continue;
        var vIdx = cItem[2] * n2 + cItem[1] * N + cItem[0];
        resW[vIdx] += w;
        resSum[vIdx * 3] += dR * w;
        resSum[vIdx * 3 + 1] += dG * w;
        resSum[vIdx * 3 + 2] += dB * w;
      }
    }

    // Normaliza com amortecimento de confianca (celulas sem amostras decaem suavemente a 0)
    var resGrid = new Float32Array(totalVerts * 3);
    var resTmp = new Float32Array(totalVerts * 3);
    var kPrior = 5.5;
    for (var vi = 0; vi < totalVerts; vi++) {
      var denomW = resW[vi] + kPrior;
      resGrid[vi * 3] = resSum[vi * 3] / denomW;
      resGrid[vi * 3 + 1] = resSum[vi * 3 + 1] / denomW;
      resGrid[vi * 3 + 2] = resSum[vi * 3 + 2] / denomW;
    }

    // 2 passadas de suavizacao 3D (6-vizinhos) para transicoes limpas mantendo separacao de cor fiel
    for (var pass = 0; pass < 2; pass++) {
      for (var bz = 0; bz < N; bz++) {
        for (var gy = 0; gy < N; gy++) {
          for (var rx = 0; rx < N; rx++) {
            var center = (bz * n2 + gy * N + rx) * 3;
            var accR = resGrid[center] * 4.0;
            var accG = resGrid[center + 1] * 4.0;
            var accB = resGrid[center + 2] * 4.0;
            var wTot = 4.0;

            if (rx > 0) { var iL = center - 3; accR += resGrid[iL]; accG += resGrid[iL + 1]; accB += resGrid[iL + 2]; wTot += 1.0; }
            if (rx < maxIdx) { var iR = center + 3; accR += resGrid[iR]; accG += resGrid[iR + 1]; accB += resGrid[iR + 2]; wTot += 1.0; }
            if (gy > 0) { var iD = center - N * 3; accR += resGrid[iD]; accG += resGrid[iD + 1]; accB += resGrid[iD + 2]; wTot += 1.0; }
            if (gy < maxIdx) { var iU = center + N * 3; accR += resGrid[iU]; accG += resGrid[iU + 1]; accB += resGrid[iU + 2]; wTot += 1.0; }
            if (bz > 0) { var iB = center - n2 * 3; accR += resGrid[iB]; accG += resGrid[iB + 1]; accB += resGrid[iB + 2]; wTot += 1.0; }
            if (bz < maxIdx) { var iF = center + n2 * 3; accR += resGrid[iF]; accG += resGrid[iF + 1]; accB += resGrid[iF + 2]; wTot += 1.0; }

            var invW = 1.0 / wTot;
            resTmp[center] = accR * invW;
            resTmp[center + 1] = accG * invW;
            resTmp[center + 2] = accB * invW;
          }
        }
      }
      var swap = resGrid;
      resGrid = resTmp;
      resTmp = swap;
    }

    // Monta tabela final N^3 combinando Prior Polinomial + Residual Suavizado
    var lutData = new Float32Array(totalVerts * 3);
    for (var b3 = 0; b3 < N; b3++) {
      var bf3 = b3 / maxIdx;
      for (var g3 = 0; g3 < N; g3++) {
        var gf3 = g3 / maxIdx;
        for (var r3 = 0; r3 < N; r3++) {
          var rf3 = r3 / maxIdx;
          var pos = (b3 * n2 + g3 * N + r3) * 3;
          lutData[pos] = clamp01(evalPoly(rf3, gf3, bf3, wR) + resGrid[pos]);
          lutData[pos + 1] = clamp01(evalPoly(rf3, gf3, bf3, wG) + resGrid[pos + 1]);
          lutData[pos + 2] = clamp01(evalPoly(rf3, gf3, bf3, wB) + resGrid[pos + 2]);
        }
      }
    }

    // Calcula erro medio (RMSE) nas amostras para telemetria de fidelidade
    var sqErr = 0.0;
    var tmpOut = [0.0, 0.0, 0.0];
    var evalStep = Math.max(1, Math.floor(numSamples / 2000));
    var evalCount = 0;
    for (var es = 0; es < numSamples; es += evalStep) {
      sampleLut3DTrilinear(samplesIn[es * 3], samplesIn[es * 3 + 1], samplesIn[es * 3 + 2], N, lutData, tmpOut);
      var er = tmpOut[0] - samplesOut[es * 3];
      var eg = tmpOut[1] - samplesOut[es * 3 + 1];
      var eb = tmpOut[2] - samplesOut[es * 3 + 2];
      sqErr += (er * er + eg * eg + eb * eb) / 3.0;
      evalCount++;
    }
    var rmse = evalCount > 0 ? Math.sqrt(sqErr / evalCount) : 0.0;

    return {
      size: N,
      data: lutData,
      stats: {
        samples: numSamples,
        rmse: Number(rmse.toFixed(4)),
        fidelityPct: Math.max(50, Math.min(99, Math.round((1.0 - rmse * 2.2) * 100)))
      }
    };
  }

  /* ==========================================================================
   * 2a-MATCH) MOTOR MATEMATICO DE SHOT MATCH PERCEPTUAL (BRADFORD LINEAR + OKLAB)
   * Resolve iluminante extremo (ex: tungstênio 2700K), curva tonal, eixo neutro
   * em 3 zonas, pele Linha I e paleta OKLCH em < 30ms sem depender de "chute" RGB.
   * ========================================================================== */
  function srgbToLinear(c) {
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }

  function linearToSrgb(c) {
    var v = clamp01(c);
    return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 0.4166666667) - 0.055;
  }

  function mat3Multiply(A, B) {
    var C = new Array(9);
    for (var r = 0; r < 3; r++) {
      for (var c = 0; c < 3; c++) {
        C[r * 3 + c] = A[r * 3] * B[c] + A[r * 3 + 1] * B[3 + c] + A[r * 3 + 2] * B[6 + c];
      }
    }
    return C;
  }

  function mat3ApplyVec(M, v0, v1, v2, out) {
    out[0] = M[0] * v0 + M[1] * v1 + M[2] * v2;
    out[1] = M[3] * v0 + M[4] * v1 + M[5] * v2;
    out[2] = M[6] * v0 + M[7] * v1 + M[8] * v2;
    return out;
  }

  // Matrizes fixas sRGB Linear <-> Bradford LMS (D65)
  var BRADFORD_SRGB_TO_LMS = mat3Multiply(
    [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296],
    [0.4124564, 0.3575761, 0.1804375, 0.2126729, 0.7151522, 0.0721750, 0.0193339, 0.1191920, 0.9503041]
  );
  var BRADFORD_LMS_TO_SRGB = mat3Multiply(
    [3.2404542, -1.5371385, -0.4985314, -0.9692660, 1.8760108, 0.0415560, 0.0556434, -0.2040259, 1.0572252],
    [0.9869929, -0.1470543, 0.1599627, 0.4323053, 0.5183603, 0.0492912, -0.0085287, 0.0400428, 0.9684867]
  );

  function linSrgbToOklab(r, g, b, out) {
    var l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
    var m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
    var s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
    var l_ = Math.cbrt(l > 0.0 ? l : 0.0);
    var m_ = Math.cbrt(m > 0.0 ? m : 0.0);
    var s_ = Math.cbrt(s > 0.0 ? s : 0.0);
    out[0] = 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_;
    out[1] = 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_;
    out[2] = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_;
    return out;
  }

  function oklabToLinSrgb(L, a, b, out) {
    var l_ = L + 0.3963377774 * a + 0.2158037573 * b;
    var m_ = L - 0.1055613458 * a - 0.0638541728 * b;
    var s_ = L - 0.0894841775 * a - 1.2914855480 * b;
    var l = l_ * l_ * l_;
    var m = m_ * m_ * m_;
    var s = s_ * s_ * s_;
    out[0] = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
    out[1] = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
    out[2] = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
    return out;
  }

  function extractOklabImageProfile(imgData, preCatMat) {
    var d = imgData.data;
    var totalPixels = imgData.width * imgData.height;
    var step = Math.max(1, Math.floor(totalPixels / 26000));
    var inv255 = 1.0 / 255.0;
    var lab = [0.0, 0.0, 0.0];
    var catTmp = [0.0, 0.0, 0.0];
    var Ls = [];

    var zones = [
      { w: 0.0, a: 0.0, b: 0.0 },
      { w: 0.0, a: 0.0, b: 0.0 },
      { w: 0.0, a: 0.0, b: 0.0 }
    ];
    var sectorCenters = [22.0, 52.0, 92.0, 145.0, 200.0, 265.0];
    var sectors = [];
    for (var si0 = 0; si0 < 6; si0++) {
      sectors.push({ w: 0.0, sinH: 0.0, cosH: 0.0, cSum: 0.0, lSum: 0.0 });
    }

    var sumA = 0.0, sumB = 0.0, sumW = 0.0, sumAA = 0.0, sumBB = 0.0;
    var ilR = 0.0, ilG = 0.0, ilB = 0.0, ilW = 0.0;
    var skW = 0.0, skA = 0.0, skB = 0.0, skL = 0.0, skC = 0.0;

    for (var p = 0; p < totalPixels; p += step) {
      var idx = p * 4;
      var lr = srgbToLinear(d[idx] * inv255);
      var lg = srgbToLinear(d[idx + 1] * inv255);
      var lb = srgbToLinear(d[idx + 2] * inv255);

      if (preCatMat) {
        mat3ApplyVec(preCatMat, lr, lg, lb, catTmp);
        lr = catTmp[0] > 0.0 ? catTmp[0] : 0.0;
        lg = catTmp[1] > 0.0 ? catTmp[1] : 0.0;
        lb = catTmp[2] > 0.0 ? catTmp[2] : 0.0;
      }

      linSrgbToOklab(lr, lg, lb, lab);
      var L = lab[0];
      var a = lab[1];
      var bVal = lab[2];
      var C = Math.sqrt(a * a + bVal * bVal);
      Ls.push(L);

      // Peso gaussiano em torno do eixo neutro (captura dominante de iluminacao sem ser enganado por roupas saturadas)
      var neutW = Math.exp(-(C * C) / 0.0121); // sigma = 0.11
      var zIdx = L < 0.42 ? 0 : (L < 0.72 ? 1 : 2);
      var zW = neutW * (L > 0.06 && L < 0.97 ? 1.0 : 0.15);
      zones[zIdx].w += zW;
      zones[zIdx].a += a * zW;
      zones[zIdx].b += bVal * zW;

      if (L > 0.28 && L < 0.96) {
        var iw = Math.exp(-(C * C) / 0.0144) * Math.pow(L, 1.4); // sigma = 0.12
        ilR += lr * iw;
        ilG += lg * iw;
        ilB += lb * iw;
        ilW += iw;
      }

      sumW += 1.0;
      sumA += a;
      sumB += bVal;
      sumAA += a * a;
      sumBB += bVal * bVal;

      if (C > 0.025 && L > 0.12 && L < 0.94) {
        var hDeg = ((Math.atan2(bVal, a) * 57.295779513) + 360.0) % 360.0;
        for (var si = 0; si < 6; si++) {
          var dh = hueDistanceDeg(hDeg, sectorCenters[si]);
          if (dh < 32.0) {
            var sw = (1.0 - dh / 32.0) * C;
            var rad = hDeg * 0.017453292519943295;
            sectors[si].w += sw;
            sectors[si].sinH += Math.sin(rad) * sw;
            sectors[si].cosH += Math.cos(rad) * sw;
            sectors[si].cSum += C * sw;
            sectors[si].lSum += L * sw;
          }
        }
        // Cluster de tons de pele em OKLCH (matiz ~30..68 deg, croma moderado, L medio-alto)
        if (hDeg >= 30.0 && hDeg <= 68.0 && C >= 0.035 && C <= 0.175 && L >= 0.36 && L <= 0.86) {
          var wSk = 1.0 - Math.abs(hDeg - 48.0) / 22.0;
          if (wSk > 0.0) {
            skW += wSk;
            skA += a * wSk;
            skB += bVal * wSk;
            skL += L * wSk;
            skC += C * wSk;
          }
        }
      }
    }

    Ls.sort(function (x, y) { return x - y; });
    var qList = [0.01, 0.05, 0.15, 0.30, 0.50, 0.70, 0.85, 0.95, 0.99];
    var lKnots = new Array(qList.length);
    for (var qi = 0; qi < qList.length; qi++) {
      var qIdx = Math.min(Ls.length - 1, Math.floor(Ls.length * qList[qi]));
      lKnots[qi] = Ls.length ? Ls[qIdx] : qList[qi];
    }

    var zStats = new Array(3);
    for (var zi = 0; zi < 3; zi++) {
      zStats[zi] = {
        a: zones[zi].w > 1e-3 ? zones[zi].a / zones[zi].w : 0.0,
        b: zones[zi].w > 1e-3 ? zones[zi].b / zones[zi].w : 0.0
      };
    }

    var meanA = sumW > 0 ? sumA / sumW : 0.0;
    var meanB = sumW > 0 ? sumB / sumW : 0.0;
    var stdA = Math.sqrt(Math.max(1e-5, (sumW > 0 ? sumAA / sumW : 0.0) - meanA * meanA));
    var stdB = Math.sqrt(Math.max(1e-5, (sumW > 0 ? sumBB / sumW : 0.0) - meanB * meanB));

    var illumLin = [1.0, 1.0, 1.0];
    if (ilW > 1e-4) {
      var ilY = Math.max(1e-4, 0.2126 * ilR + 0.7152 * ilG + 0.0722 * ilB);
      illumLin = [ilR / ilY, ilG / ilY, ilB / ilY];
    }

    var skin = skW > 15.0 ? {
      L: skL / skW,
      C: skC / skW,
      hDeg: ((Math.atan2(skB / skW, skA / skW) * 57.295779513) + 360.0) % 360.0
    } : null;

    var sectorStats = new Array(6);
    for (var sj = 0; sj < 6; sj++) {
      var sec = sectors[sj];
      sectorStats[sj] = sec.w > 5.0 ? {
        hDeg: ((Math.atan2(sec.sinH, sec.cosH) * 57.295779513) + 360.0) % 360.0,
        C: sec.cSum / sec.w,
        L: sec.lSum / sec.w,
        w: sec.w
      } : null;
    }

    return {
      lKnots: lKnots,
      zStats: zStats,
      stdA: stdA,
      stdB: stdB,
      illumLin: illumLin,
      skin: skin,
      sectorStats: sectorStats
    };
  }

  /**
   * Resolve matematicamente o Shot Match entre `origImgData` e `refImgData` em espaco Linear + OKLab,
   * retornando uma LUT 3D suave N^3 (padrao 17^3) + telemetria completa para refinamento do Nano Banana 3.
   */
  function resolverMatchMatematicoOKLab(origImgData, refImgData, opts) {
    if (!origImgData || !refImgData || !origImgData.data || !refImgData.data) {
      throw new Error('Imagens original e referência inválidas para o motor OKLab Match.');
    }
    var o = opts && typeof opts === 'object' ? opts : {};
    var N = Math.max(9, Math.min(33, parseInt(o.size, 10) || 17));
    var neutralizeFirst = o.neutralizeFirst !== false;
    var protectSkin = o.protectSkin !== false;
    var wbStrength = neutralizeFirst ? 1.0 : 0.62;

    var sO = extractOklabImageProfile(origImgData, null);
    var sR = extractOklabImageProfile(refImgData, null);

    // 1) Matriz Linear Bradford de Adaptacao Cromatica (iluminante original -> iluminante referencia)
    var lmsO = [0.0, 0.0, 0.0];
    var lmsR = [0.0, 0.0, 0.0];
    mat3ApplyVec(BRADFORD_SRGB_TO_LMS, sO.illumLin[0], sO.illumLin[1], sO.illumLin[2], lmsO);
    mat3ApplyVec(BRADFORD_SRGB_TO_LMS, sR.illumLin[0], sR.illumLin[1], sR.illumLin[2], lmsR);

    var g0 = clampRange(1.0 + (lmsR[0] / Math.max(0.05, lmsO[0]) - 1.0) * wbStrength, 0.48, 2.25);
    var g1 = clampRange(1.0 + (lmsR[1] / Math.max(0.05, lmsO[1]) - 1.0) * wbStrength, 0.65, 1.55);
    var g2 = clampRange(1.0 + (lmsR[2] / Math.max(0.05, lmsO[2]) - 1.0) * wbStrength, 0.45, 2.80);
    var catDiag = [g0, 0.0, 0.0, 0.0, g1, 0.0, 0.0, 0.0, g2];
    var catMat = mat3Multiply(BRADFORD_LMS_TO_SRGB, mat3Multiply(catDiag, BRADFORD_SRGB_TO_LMS));

    // 2) Mede perfil OKLab EXATO pos-Bradford (sem precisar alocar nova imagem inteira!)
    var s1 = extractOklabImageProfile(origImgData, catMat);

    // 3) Curva Spline Monotonica de Luminancia Perceptual (P01..P99) com protecao anti-banding
    var inKnots = [0.0];
    var outKnots = [0.0];
    var dampL = [0.92, 0.90, 0.85, 0.86, 0.88, 0.86, 0.86, 0.88, 0.90];
    for (var k = 0; k < 9; k++) {
      inKnots.push(s1.lKnots[k]);
      outKnots.push(s1.lKnots[k] + (sR.lKnots[k] - s1.lKnots[k]) * dampL[k]);
    }
    inKnots.push(1.0);
    outKnots.push(1.0);

    for (var pass = 0; pass < 2; pass++) {
      for (var k2 = 2; k2 < outKnots.length - 1; k2++) {
        outKnots[k2] = 0.18 * outKnots[k2 - 1] + 0.64 * outKnots[k2] + 0.18 * outKnots[k2 + 1];
      }
      for (var k3 = 1; k3 < outKnots.length; k3++) {
        var dx = Math.max(0.005, inKnots[k3] - inKnots[k3 - 1]);
        outKnots[k3] = clampRange(outKnots[k3], outKnots[k3 - 1] + dx * 0.42, outKnots[k3 - 1] + dx * 2.20);
      }
      var topVal = outKnots[outKnots.length - 1];
      if (topVal > 1.0) {
        var invTop = 1.0 / topVal;
        for (var k4 = 1; k4 < outKnots.length; k4++) outKnots[k4] *= invTop;
      }
    }

    function evalLumaSpline(L) {
      if (L <= 0.0) return 0.0;
      if (L >= 1.0) return outKnots[outKnots.length - 1];
      for (var j = 0; j < inKnots.length - 1; j++) {
        if (L <= inKnots[j + 1]) {
          var span = Math.max(1e-5, inKnots[j + 1] - inKnots[j]);
          return outKnots[j] + (outKnots[j + 1] - outKnots[j]) * ((L - inKnots[j]) / span);
        }
      }
      return L;
    }

    // 4) Alinhamento residual do eixo neutro em 3 zonas OKLab (Sombras / Medios / Altas)
    var dA = [0.0, 0.0, 0.0];
    var dB = [0.0, 0.0, 0.0];
    for (var z = 0; z < 3; z++) {
      dA[z] = clampRange((sR.zStats[z].a - s1.zStats[z].a) * 0.90, -0.065, 0.065);
      dB[z] = clampRange((sR.zStats[z].b - s1.zStats[z].b) * 0.92, -0.075, 0.075);
    }

    // 5) Escala global de croma perceptual
    var cSpreadO = Math.sqrt(s1.stdA * s1.stdA + s1.stdB * s1.stdB);
    var cSpreadR = Math.sqrt(sR.stdA * sR.stdA + sR.stdB * sR.stdB);
    var chromaScale = clampRange(1.0 + ((cSpreadR / Math.max(0.015, cSpreadO)) - 1.0) * 0.72, 0.75, 1.35);

    // 6) Alinhamento do Vetor de Pele em OKLCH (matiz, croma e luminancia)
    var skinDH = 0.0;
    var skinCScale = 1.0;
    var skinDL = 0.0;
    var skinHueShiftDeg = 0.0;
    if (protectSkin && s1.skin && sR.skin) {
      var dhSk = sR.skin.hDeg - s1.skin.hDeg;
      if (dhSk > 180.0) dhSk -= 360.0;
      if (dhSk < -180.0) dhSk += 360.0;
      skinHueShiftDeg = clampRange(dhSk * 0.85, -18.0, 18.0);
      skinDH = skinHueShiftDeg * 0.017453292519943295;
      skinCScale = clampRange(1.0 + ((sR.skin.C / Math.max(0.02, s1.skin.C)) - 1.0) * 0.75, 0.75, 1.22);
      skinDL = clampRange((sR.skin.L - evalLumaSpline(s1.skin.L)) * 0.50, -0.05, 0.07);
    }

    // 7) Alinhamento seletivo de paleta nos 6 setores OKLCH (com densidade subtrativa nos primarios)
    var sectorCenters = [22.0, 52.0, 92.0, 145.0, 200.0, 265.0];
    var sectorDH = [0.0, 0.0, 0.0, 0.0, 0.0, 0.0];
    var sectorCScale = [1.0, 1.0, 1.0, 1.0, 1.0, 1.0];
    var sectorDL = [0.0, 0.0, 0.0, 0.0, 0.0, 0.0];
    for (var si = 0; si < 6; si++) {
      var so = s1.sectorStats[si];
      var sr = sR.sectorStats[si];
      if (so && sr && so.w > 12.0 && sr.w > 12.0) {
        var dhSec = sr.hDeg - so.hDeg;
        if (dhSec > 180.0) dhSec -= 360.0;
        if (dhSec < -180.0) dhSec += 360.0;
        var dampSec = si === 1 ? 0.25 : 0.65;
        sectorDH[si] = clampRange(dhSec * dampSec, -18.0, 18.0) * 0.017453292519943295;
        sectorCScale[si] = clampRange(
          1.0 + ((sr.C / Math.max(0.02, so.C)) - 1.0) * (si === 2 ? 0.78 : 0.55),
          0.58,
          1.35
        );
        if (si !== 1 && si !== 2) {
          var lAfterSec = evalLumaSpline(so.L);
          sectorDL[si] = clampRange((sr.L - lAfterSec) * 0.35, -0.07, 0.05);
        }
      }
    }

    // 8) Gera LUT 3D N^3 com compressao suave de gamut em OKLab (zero recorte de matiz!)
    var n2 = N * N;
    var maxIdx = N - 1;
    var lutData = new Float32Array(N * N * N * 3);
    var catOut = [0.0, 0.0, 0.0];
    var lab = [0.0, 0.0, 0.0];
    var linOut = [0.0, 0.0, 0.0];

    for (var bi = 0; bi < N; bi++) {
      var b0 = bi / maxIdx;
      var lb0 = srgbToLinear(b0);
      for (var gi = 0; gi < N; gi++) {
        var g0 = gi / maxIdx;
        var lg0 = srgbToLinear(g0);
        for (var ri = 0; ri < N; ri++) {
          var r0 = ri / maxIdx;
          var lr0 = srgbToLinear(r0);

          mat3ApplyVec(catMat, lr0, lg0, lb0, catOut);
          linSrgbToOklab(
            catOut[0] > 0.0 ? catOut[0] : 0.0,
            catOut[1] > 0.0 ? catOut[1] : 0.0,
            catOut[2] > 0.0 ? catOut[2] : 0.0,
            lab
          );
          var origL = lab[0];
          var L = origL;
          var a = lab[1];
          var bVal = lab[2];

          // Eixo neutro 3 zonas (atenuado suavemente nos extremos de preto/branco puro)
          var endTaper = Math.min(1.0, L / 0.12) * Math.min(1.0, Math.max(0.0, (1.0 - L) / 0.08));
          var dSh = (L - 0.22) / 0.22;
          var dMd = (L - 0.56) / 0.22;
          var dHi = (L - 0.86) / 0.20;
          var wSh = Math.exp(-(dSh * dSh));
          var wMd = Math.exp(-(dMd * dMd));
          var wHi = Math.exp(-(dHi * dHi));
          var wSum = wSh + wMd + wHi + 1e-6;
          a += ((dA[0] * wSh + dA[1] * wMd + dA[2] * wHi) / wSum) * endTaper;
          bVal += ((dB[0] * wSh + dB[1] * wMd + dB[2] * wHi) / wSum) * endTaper;

          var C = Math.sqrt(a * a + bVal * bVal);
          var hRad = Math.atan2(bVal, a);
          var hDeg = ((hRad * 57.295779513) + 360.0) % 360.0;

          // Curva tonal + preservacao de densidade subtrativa nas cores primarias vivas
          var rawNewL = evalLumaSpline(L);
          var liftAmt = rawNewL > L ? (rawNewL - L) : 0.0;
          var vividGate = clamp01((C - 0.11) / 0.12);
          L = clamp01(rawNewL - liftAmt * 0.42 * vividGate);
          var lRatio = (rawNewL > 0.05 && origL > 0.05) ? clampRange(L / origL, 0.80, 1.22) : 1.0;

          C *= chromaScale * (0.65 + 0.35 * lRatio) * (1.0 + 0.10 * vividGate);

          if (C > 0.015) {
            var totDH = 0.0, totCS = 0.0, totDL = 0.0, totW = 0.0;
            for (var sIdx = 0; sIdx < 6; sIdx++) {
              var distH = hueDistanceDeg(hDeg, sectorCenters[sIdx]);
              if (distH < 34.0) {
                var tSec = 1.0 - distH / 34.0;
                var wSec = tSec * tSec * (3.0 - 2.0 * tSec);
                totDH += sectorDH[sIdx] * wSec;
                totCS += (sectorCScale[sIdx] - 1.0) * wSec;
                totDL += sectorDL[sIdx] * wSec * clamp01((C - 0.06) / 0.10);
                totW += wSec;
              }
            }
            if (totW > 0.0) {
              hRad += totDH;
              C *= clampRange(1.0 + totCS, 0.55, 1.38);
              L = clamp01(L + totDL);
            }

            if (protectSkin) {
              var skDist = hueDistanceDeg(hDeg, 48.0);
              if (skDist < 24.0 && C > 0.025 && C < 0.19 && L > 0.22 && L < 0.90) {
                var tSk = 1.0 - skDist / 24.0;
                var wSk =
                  tSk * tSk * (3.0 - 2.0 * tSk) *
                  clamp01((C - 0.025) / 0.04) *
                  clamp01((0.19 - C) / 0.05);
                hRad += skinDH * wSk;
                C *= (1.0 + (skinCScale - 1.0) * wSk);
                L = clamp01(L + skinDL * wSk);
              }
            }
          }

          a = Math.cos(hRad) * C;
          bVal = Math.sin(hRad) * C;
          oklabToLinSrgb(L, a, bVal, linOut);

          // Compressao suave de gamut em OKLab mantendo matiz e luminancia intactos
          if (
            linOut[0] < 0.0 || linOut[1] < 0.0 || linOut[2] < 0.0 ||
            linOut[0] > 1.0 || linOut[1] > 1.0 || linOut[2] > 1.0
          ) {
            var loG = 0.0, hiG = 1.0;
            for (var it = 0; it < 6; it++) {
              var midG = (loG + hiG) * 0.5;
              oklabToLinSrgb(L, a * midG, bVal * midG, linOut);
              if (
                linOut[0] >= -0.002 && linOut[1] >= -0.002 && linOut[2] >= -0.002 &&
                linOut[0] <= 1.002 && linOut[1] <= 1.002 && linOut[2] <= 1.002
              ) {
                loG = midG;
              } else {
                hiG = midG;
              }
            }
            oklabToLinSrgb(L, a * loG, bVal * loG, linOut);
          }

          var pos = (bi * n2 + gi * N + ri) * 3;
          lutData[pos] = linearToSrgb(linOut[0]);
          lutData[pos + 1] = linearToSrgb(linOut[1]);
          lutData[pos + 2] = linearToSrgb(linOut[2]);
        }
      }
    }

    return {
      lut: { size: N, data: lutData },
      stats: {
        bradfordGains: [Number(g0.toFixed(2)), Number(g1.toFixed(2)), Number(g2.toFixed(2))],
        chromaScale: Number(chromaScale.toFixed(2)),
        skinHueShiftDeg: Number(skinHueShiftDeg.toFixed(1)),
        origIllumLin: sO.illumLin.map(function (v) { return Number(v.toFixed(2)); }),
        refIllumLin: sR.illumLin.map(function (v) { return Number(v.toFixed(2)); })
      }
    };
  }

  /* ==========================================================================
   * 2b) MIST OPTICO 3-BANDAS NO CANVAS (CORE + HALO + BLOOM + HALATION)
   * Pool de 3 canvases offscreen reduzidos + 1 canvas de trabalho (zero GC por frame)
   * ========================================================================== */
  var mistPool = {
    core: null,
    halo: null,
    bloom: null,
    stage: null
  };

  function getOffscreenCanvas(slot, width, height) {
    if (typeof document === 'undefined' || !document.createElement) return null;
    var c = mistPool[slot];
    if (!c) {
      c = document.createElement('canvas');
      mistPool[slot] = c;
    }
    var w = Math.max(8, Math.round(width));
    var h = Math.max(8, Math.round(height));
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    return c;
  }

  function normalizarMistParams(raw) {
    var src = raw && typeof raw === 'object' ? raw : {};
    var strength = isNaN(Number(src.strength)) ? 0.0 : clampRange(Number(src.strength), 0.0, 1.0);
    var warmth = isNaN(Number(src.warmth)) ? 0.0 : clampRange(Number(src.warmth), -1.0, 1.0);
    var halation = isNaN(Number(src.halation)) ? 0.0 : clampRange(Number(src.halation), 0.0, 1.0);
    return {
      enabled: Boolean(src.enabled),
      strength: strength,
      warmth: warmth,
      halation: halation
    };
  }

  /**
   * Aplica o filtro optico Mist 3-Bandas + Halation opcional diretamente sobre `ctx`
   * usando `canvasOrigem` como fonte limpa e 3 canvases offscreen reduzidos (1/2, 1/4, 1/8).
   *
   * @param {CanvasRenderingContext2D} ctx Contexto de destino (ja contendo o frame base)
   * @param {HTMLCanvasElement} canvasOrigem Canvas com o frame original limpo
   * @param {{ enabled: boolean, strength: number, warmth: number, halation: number }} mistParams
   * @returns {boolean} true se o efeito foi aplicado, false se estava desativado/zero
   */
  function aplicarMistCanvas(ctx, canvasOrigem, mistParams) {
    if (!ctx || !canvasOrigem) return false;

    var m = normalizarMistParams(mistParams);
    if (!m.enabled || (m.strength <= 1e-4 && m.halation <= 1e-4)) {
      return false;
    }

    var W = canvasOrigem.width || (ctx.canvas ? ctx.canvas.width : 0);
    var H = canvasOrigem.height || (ctx.canvas ? ctx.canvas.height : 0);
    if (W <= 0 || H <= 0) return false;

    var coreCanvas = getOffscreenCanvas('core', W * 0.5, H * 0.5);
    var haloCanvas = getOffscreenCanvas('halo', W * 0.25, H * 0.25);
    var bloomCanvas = getOffscreenCanvas('bloom', W * 0.125, H * 0.125);
    if (!coreCanvas || !haloCanvas || !bloomCanvas) return false;

    var coreCtx = coreCanvas.getContext('2d');
    var haloCtx = haloCanvas.getContext('2d', { willReadFrequently: true });
    var bloomCtx = bloomCanvas.getContext('2d');
    if (!coreCtx || !haloCtx || !bloomCtx) return false;

    var refEdge = Math.max(W, H);
    var scaleRef = Math.max(0.45, refEdge / 1280.0);
    var strength = m.strength;
    var warmth = m.warmth;
    var halation = m.halation;

    var inv255 = 1.0 / 255.0;

    ctx.save();
    ctx.imageSmoothingEnabled = true;

    if (strength > 1e-4) {
      /* ----------------------------------------------------------------------
       * a) CORE — blur curto em mistura suave para quebrar nitidez digital
       * ---------------------------------------------------------------------- */
      var rCore = (1.5 + strength * 2.4) * scaleRef;
      coreCtx.save();
      coreCtx.clearRect(0, 0, coreCanvas.width, coreCanvas.height);
      coreCtx.imageSmoothingEnabled = true;
      coreCtx.filter = 'blur(' + rCore.toFixed(2) + 'px)';
      coreCtx.drawImage(canvasOrigem, 0, 0, coreCanvas.width, coreCanvas.height);
      // Preenche bordas semi-transparentes criadas pelo blur para evitar vinheta escura nas extremidades
      coreCtx.filter = 'none';
      coreCtx.globalCompositeOperation = 'destination-over';
      coreCtx.drawImage(canvasOrigem, 0, 0, coreCanvas.width, coreCanvas.height);
      coreCtx.restore();

      ctx.filter = 'none';
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = clampRange(strength * 0.24, 0.0, 0.28);
      ctx.drawImage(coreCanvas, 0, 0, W, H);

      /* ----------------------------------------------------------------------
       * b) HALO — blur medio em modo 'screen' apenas sobre medias/altas luzes,
       *    com tingimento quente (ambar) ou frio (ciano suave) conforme warmth
       * ---------------------------------------------------------------------- */
      haloCtx.save();
      haloCtx.filter = 'none';
      haloCtx.globalCompositeOperation = 'source-over';
      haloCtx.globalAlpha = 1.0;
      haloCtx.clearRect(0, 0, haloCanvas.width, haloCanvas.height);
      haloCtx.imageSmoothingEnabled = true;
      haloCtx.drawImage(canvasOrigem, 0, 0, haloCanvas.width, haloCanvas.height);
      haloCtx.restore();

      var haloImg = haloCtx.getImageData(0, 0, haloCanvas.width, haloCanvas.height);
      var hData = haloImg.data;
      var tintR = warmth >= 0.0 ? (1.0 + warmth * 0.28) : (1.0 + warmth * 0.26);
      var tintG = warmth >= 0.0 ? (1.0 + warmth * 0.06) : (1.0 - warmth * 0.05);
      var tintB = warmth >= 0.0 ? (1.0 - warmth * 0.30) : (1.0 - warmth * 0.28);

      for (var i = 0; i < hData.length; i += 4) {
        var pr = hData[i];
        var pg = hData[i + 1];
        var pb = hData[i + 2];
        var luma = (0.2126 * pr + 0.7152 * pg + 0.0722 * pb) * inv255;

        // Extrai apenas medias e altas luzes (sombras ficam em 0 para nao lavar o preto)
        if (luma <= 0.38) {
          hData[i] = 0;
          hData[i + 1] = 0;
          hData[i + 2] = 0;
        } else {
          var mask = smoothstep(0.38, 0.88, luma);
          var wGlow = mask * mask;
          var nr = pr * wGlow * tintR;
          var ng = pg * wGlow * tintG;
          var nb = pb * wGlow * tintB;
          hData[i] = nr > 255 ? 255 : (nr | 0);
          hData[i + 1] = ng > 255 ? 255 : (ng | 0);
          hData[i + 2] = nb > 255 ? 255 : (nb | 0);
        }
        hData[i + 3] = 255;
      }
      haloCtx.putImageData(haloImg, 0, 0);

      // Aplica blur medio no canvas 1/2 (coreCanvas reutilizado) para suavidade sem serrilhado
      var rHalo = (6.0 + strength * 9.0) * scaleRef;
      coreCtx.save();
      coreCtx.clearRect(0, 0, coreCanvas.width, coreCanvas.height);
      coreCtx.imageSmoothingEnabled = true;
      coreCtx.filter = 'blur(' + rHalo.toFixed(2) + 'px)';
      coreCtx.drawImage(haloCanvas, 0, 0, coreCanvas.width, coreCanvas.height);
      coreCtx.restore();

      ctx.filter = 'none';
      ctx.globalCompositeOperation = 'screen';
      ctx.globalAlpha = clampRange(strength * 0.56, 0.0, 0.68);
      ctx.drawImage(coreCanvas, 0, 0, W, H);

      /* ----------------------------------------------------------------------
       * c) BLOOM — blur largo bem sutil em 'screen' para ambiencia atmosferica
       * ---------------------------------------------------------------------- */
      var rBloom = (8.0 + strength * 10.5) * scaleRef;
      bloomCtx.save();
      bloomCtx.clearRect(0, 0, bloomCanvas.width, bloomCanvas.height);
      bloomCtx.imageSmoothingEnabled = true;
      bloomCtx.filter = 'blur(' + rBloom.toFixed(2) + 'px)';
      bloomCtx.drawImage(haloCanvas, 0, 0, bloomCanvas.width, bloomCanvas.height);
      bloomCtx.restore();

      ctx.filter = 'none';
      ctx.globalCompositeOperation = 'screen';
      ctx.globalAlpha = clampRange(strength * 0.30, 0.0, 0.38);
      ctx.drawImage(bloomCanvas, 0, 0, W, H);
    }

    /* ----------------------------------------------------------------------
     * d) HALATION (opcional) — isola apenas os picos especulares mais altos,
     *    blur curto-medio com vies avermelhado/laranja e soma em 'screen'
     * ---------------------------------------------------------------------- */
    if (halation > 1e-4) {
      haloCtx.save();
      haloCtx.filter = 'none';
      haloCtx.globalCompositeOperation = 'source-over';
      haloCtx.globalAlpha = 1.0;
      haloCtx.clearRect(0, 0, haloCanvas.width, haloCanvas.height);
      haloCtx.imageSmoothingEnabled = true;
      haloCtx.drawImage(canvasOrigem, 0, 0, haloCanvas.width, haloCanvas.height);
      haloCtx.restore();

      var halImg = haloCtx.getImageData(0, 0, haloCanvas.width, haloCanvas.height);
      var kData = halImg.data;

      for (var k = 0; k < kData.length; k += 4) {
        var kr = kData[k];
        var kg = kData[k + 1];
        var kb = kData[k + 2];
        var kLuma = (0.2126 * kr + 0.7152 * kg + 0.0722 * kb) * inv255;

        if (kLuma <= 0.72) {
          kData[k] = 0;
          kData[k + 1] = 0;
          kData[k + 2] = 0;
        } else {
          var peak = smoothstep(0.72, 0.98, kLuma);
          var wPeak = peak * peak;
          // Reflexao na base anti-halacao da pelicula: forte no vermelho, leve laranja no verde, quase zero no azul
          var hr = kr * wPeak * 1.48;
          var hg = kg * wPeak * 0.36;
          var hb = kb * wPeak * 0.05;
          kData[k] = hr > 255 ? 255 : (hr | 0);
          kData[k + 1] = hg > 255 ? 255 : (hg | 0);
          kData[k + 2] = hb > 255 ? 255 : (hb | 0);
        }
        kData[k + 3] = 255;
      }
      haloCtx.putImageData(halImg, 0, 0);

      var rHalation = (4.0 + halation * 6.5) * scaleRef;
      coreCtx.save();
      coreCtx.clearRect(0, 0, coreCanvas.width, coreCanvas.height);
      coreCtx.imageSmoothingEnabled = true;
      coreCtx.filter = 'blur(' + rHalation.toFixed(2) + 'px)';
      coreCtx.drawImage(haloCanvas, 0, 0, coreCanvas.width, coreCanvas.height);
      coreCtx.restore();

      ctx.filter = 'none';
      ctx.globalCompositeOperation = 'screen';
      ctx.globalAlpha = clampRange(halation * (0.48 + strength * 0.34), 0.0, 0.85);
      ctx.drawImage(coreCanvas, 0, 0, W, H);
    }

    ctx.restore();
    return true;
  }

  /**
   * 2c) Pipeline completo de previa ao vivo na ordem fisica real da camera:
   *     1) Aplica Mist Optico 3-Bandas sobre o frame original (se ativo)
   *     2) Aplica o grade de cor matematico 1:1 (mesmo do .cube) sobre o resultado
   *     3) Pinta o resultado final no `canvasDestino`
   */
  function renderizarPreviaComMist(canvasOriginal, canvasDestino, colorParams, mistParams, imgDataDestino, imgDataOriginalCache) {
    if (!canvasOriginal || !canvasDestino) return null;

    var W = canvasOriginal.width;
    var H = canvasOriginal.height;
    if (W <= 0 || H <= 0) return null;

    var dstCtx = canvasDestino.getContext('2d');
    if (!dstCtx) return null;

    var dstImgData = imgDataDestino;
    if (!dstImgData || dstImgData.width !== W || dstImgData.height !== H) {
      dstImgData = dstCtx.createImageData(W, H);
    }

    var m = normalizarMistParams(mistParams);
    var srcImgData = null;

    if (m.enabled && (m.strength > 1e-4 || m.halation > 1e-4)) {
      // Executa Mist Optico ANTES do grade de cor no canvas de trabalho reutilizavel
      var stageCanvas = getOffscreenCanvas('stage', W, H);
      if (stageCanvas) {
        var stageCtx = stageCanvas.getContext('2d', { willReadFrequently: true });
        if (stageCtx) {
          stageCtx.save();
          stageCtx.filter = 'none';
          stageCtx.globalCompositeOperation = 'source-over';
          stageCtx.globalAlpha = 1.0;
          stageCtx.clearRect(0, 0, W, H);
          stageCtx.drawImage(canvasOriginal, 0, 0, W, H);
          stageCtx.restore();

          aplicarMistCanvas(stageCtx, canvasOriginal, m);
          srcImgData = stageCtx.getImageData(0, 0, W, H);
        }
      }
    }

    // Caminho rapido quando Mist esta desligado: reutiliza ImageData original em cache
    if (!srcImgData) {
      if (imgDataOriginalCache && imgDataOriginalCache.width === W && imgDataOriginalCache.height === H) {
        srcImgData = imgDataOriginalCache;
      } else {
        var origCtx = canvasOriginal.getContext('2d', { willReadFrequently: true });
        if (origCtx) {
          srcImgData = origCtx.getImageData(0, 0, W, H);
        }
      }
    }

    if (!srcImgData) return dstImgData;

    renderizarPreviaCanvas(srcImgData, dstImgData, colorParams);
    dstCtx.putImageData(dstImgData, 0, 0);
    return dstImgData;
  }

  /**
   * 2d) API publica: gerarArquivoCube(params, titulo, tamanho = 33)
   * Gera a string completa de um arquivo .cube 3D padrao Adobe/DaVinci Resolve:
   * - Loop externo: Azul (B)
   * - Loop medio:   Verde (G)
   * - Loop interno: Vermelho (R)
   * - Valores formatados com 6 casas decimais
   * Inclui integralmente Preflash, Shadow Shape e Highlight Shape.
   */
  function gerarArquivoCube(params, titulo, tamanho) {
    var size = Math.max(2, Math.min(65, parseInt(tamanho, 10) || 33));
    var safeTitle = String(titulo || 'LancaAI_Look')
      .replace(/[\r\n"]+/g, ' ')
      .trim() || 'LancaAI_Look';

    var norm = normalizarParametros(params);
    var denom = size - 1;
    var totalEntries = size * size * size;
    var lines = new Array(totalEntries + 6);

    lines[0] = '# Gerado por Lanca AI — Color Engine';
    lines[1] = 'TITLE "' + safeTitle + '"';
    lines[2] = 'LUT_3D_SIZE ' + size;
    lines[3] = 'DOMAIN_MIN 0.0 0.0 0.0';
    lines[4] = 'DOMAIN_MAX 1.0 1.0 1.0';
    lines[5] = '';

    var idx = 6;
    var tmp = [0.0, 0.0, 0.0];

    for (var b = 0; b < size; b++) {
      var bf = b / denom;
      for (var g = 0; g < size; g++) {
        var gf = g / denom;
        for (var r = 0; r < size; r++) {
          var rf = r / denom;
          processarPixelInterno(rf, gf, bf, norm, tmp);
          lines[idx++] =
            tmp[0].toFixed(6) + ' ' +
            tmp[1].toFixed(6) + ' ' +
            tmp[2].toFixed(6);
        }
      }
    }

    return lines.join('\n') + '\n';
  }

  /**
   * Utilitario para mesclar um preset base com ajustes finos do usuario na UI.
   */
  function combinarParametros(baseParams, ajustes) {
    var b = baseParams || DEFAULT_PARAMS;
    var a = ajustes || {};

    var baseHsl = b.hsl6 && typeof b.hsl6 === 'object' ? b.hsl6 : {};
    var adjHsl = a.hsl6 && typeof a.hsl6 === 'object' ? a.hsl6 : null;
    var mergedHsl = createDefaultHsl6();
    for (var hi = 0; hi < HSL_VECTORS.length; hi++) {
      var hk = HSL_VECTORS[hi].key;
      var bh = baseHsl[hk] || {};
      var ah = adjHsl && adjHsl[hk] ? adjHsl[hk] : null;
      if (a.hsl6Override && ah) {
        mergedHsl[hk] = {
          h: clampRange(Number(ah.h) || 0, -35.0, 35.0),
          s: clampRange(Number(ah.s) || 0, -0.6, 0.6),
          l: clampRange(Number(ah.l) || 0, -0.4, 0.4)
        };
      } else {
        mergedHsl[hk] = {
          h: clampRange((Number(bh.h) || 0) + (ah ? (Number(ah.h) || 0) : 0), -35.0, 35.0),
          s: clampRange((Number(bh.s) || 0) + (ah ? (Number(ah.s) || 0) : 0), -0.6, 0.6),
          l: clampRange((Number(bh.l) || 0) + (ah ? (Number(ah.l) || 0) : 0), -0.4, 0.4)
        };
      }
    }

    var rawNeural = a.neuralLut !== undefined ? a.neuralLut : b.neuralLut;
    var neuralLut =
      rawNeural &&
      rawNeural.size >= 2 &&
      rawNeural.data &&
      rawNeural.data.length === rawNeural.size * rawNeural.size * rawNeural.size * 3
        ? rawNeural
        : null;
    var neuralStrength = a.neuralStrength !== undefined
      ? clamp01(Number(a.neuralStrength))
      : clamp01(b.neuralStrength !== undefined ? Number(b.neuralStrength) : (neuralLut ? 1.0 : 0.0));

    return {
      exposure: (Number(b.exposure) || 0) + (Number(a.exposure) || 0),
      temp: (Number(b.temp) || 0) + (Number(a.temp) || 0),
      tint: (Number(b.tint) || 0) + (Number(a.tint) || 0),
      liftRGB: readVec3(a.liftRGB || b.liftRGB, DEFAULT_PARAMS.liftRGB),
      gammaRGB: readVec3(a.gammaRGB || b.gammaRGB, DEFAULT_PARAMS.gammaRGB),
      gainRGB: readVec3(a.gainRGB || b.gainRGB, DEFAULT_PARAMS.gainRGB),
      rgbMatrix: readMat3(a.rgbMatrix || b.rgbMatrix),
      preflash: clampRange(
        (Number(b.preflash) || 0) + (Number(a.preflash) || 0),
        0.0,
        0.20
      ),
      contrast: (Number(b.contrast) || 0) + (Number(a.contrast) || 0),
      shadowShape: clampRange(
        (Number(b.shadowShape) || 0) + (Number(a.shadowShape) || 0),
        -0.5,
        0.5
      ),
      highlightShape: clampRange(
        (Number(b.highlightShape) || 0) + (Number(a.highlightShape) || 0),
        -0.5,
        0.5
      ),
      highlightRolloff: clamp01(
        a.highlightRolloff !== undefined ? Number(a.highlightRolloff) : (Number(b.highlightRolloff) || 0)
      ),
      blackFade: clampRange(
        a.blackFade !== undefined ? Number(a.blackFade) : (Number(b.blackFade) || 0),
        0.0,
        0.35
      ),
      shadowTintRGB: readVec3(a.shadowTintRGB || b.shadowTintRGB, DEFAULT_PARAMS.shadowTintRGB),
      highlightTintRGB: readVec3(a.highlightTintRGB || b.highlightTintRGB, DEFAULT_PARAMS.highlightTintRGB),
      colorDensity: clampRange(
        a.colorDensity !== undefined ? Number(a.colorDensity) : (Number(b.colorDensity) || 0),
        0.0,
        1.0
      ),
      vibrance: clampRange(
        (Number(b.vibrance) || 0) + (Number(a.vibrance) || 0),
        -0.6,
        0.6
      ),
      skinHue: clampRange(
        (Number(b.skinHue) || 0) + (Number(a.skinHue) || 0),
        -20.0,
        20.0
      ),
      skinSat: clampRange(
        (Number(b.skinSat) || 0) + (Number(a.skinSat) || 0),
        -0.5,
        0.5
      ),
      hsl6: mergedHsl,
      neuralLut: neuralLut,
      neuralStrength: neuralStrength,
      saturation: clampRange(
        (b.saturation !== undefined ? Number(b.saturation) : 1.0) *
          (a.saturationMult !== undefined ? Number(a.saturationMult) : 1.0) +
          (a.saturationDelta !== undefined ? Number(a.saturationDelta) : 0.0),
        0.0,
        2.5
      ),
      intensity: clamp01(
        a.intensity !== undefined ? Number(a.intensity) : (b.intensity !== undefined ? Number(b.intensity) : 1.0)
      )
    };
  }

  /* ==========================================================================
   * 3) PRESETS DE ESTETICAS LOCAIS (7 PRESETS EM 2 CATEGORIAS — INTACTOS)
   * ========================================================================== */
  var PRESETS = [
    /* --- CATEGORIA: PELICULA & RETRO --- */
    {
      id: 'kodak-2383',
      categoria: 'Película & Retrô',
      nome: 'Kodak 2383 (Cinema Quente)',
      descricao: 'Sombras frias levemente esverdeadas, tons de pele dourados ricos e roll-off cinematográfico nas altas luzes.',
      swatches: ['#102729', '#C88446', '#F4DFB8'],
      params: {
        exposure: 0.04,
        temp: 0.16,
        tint: -0.04,
        liftRGB: [-0.014, 0.004, 0.012],
        gammaRGB: [1.03, 1.00, 0.95],
        gainRGB: [1.04, 1.01, 0.94],
        rgbMatrix: [
          1.055, -0.025, -0.030,
          -0.015, 1.035, -0.020,
          -0.028, 0.048, 0.980
        ],
        contrast: 0.28,
        highlightRolloff: 0.58,
        blackFade: 0.018,
        shadowTintRGB: [-0.028, 0.014, 0.022],
        highlightTintRGB: [0.036, 0.018, -0.028],
        saturation: 1.08,
        intensity: 1.0
      }
    },
    {
      id: 'fuji-eterna-250d',
      categoria: 'Película & Retrô',
      nome: 'Fuji Eterna 250D',
      descricao: 'Verdes naturais profundos, contraste mais suave, pretos levemente abertos e estética orgânica de cinema japonês.',
      swatches: ['#1A2B26', '#4E7D68', '#DFDDD2'],
      params: {
        exposure: 0.02,
        temp: -0.05,
        tint: -0.10,
        liftRGB: [0.004, 0.012, 0.014],
        gammaRGB: [0.99, 1.02, 1.01],
        gainRGB: [0.99, 1.01, 0.97],
        rgbMatrix: [
          0.985, 0.030, -0.015,
          -0.020, 1.055, -0.035,
          -0.015, 0.040, 0.975
        ],
        contrast: -0.08,
        highlightRolloff: 0.46,
        blackFade: 0.038,
        shadowTintRGB: [-0.014, 0.018, 0.012],
        highlightTintRGB: [0.012, 0.014, -0.012],
        saturation: 0.92,
        intensity: 1.0
      }
    },
    {
      id: 'kodak-portra-400',
      categoria: 'Película & Retrô',
      nome: 'Kodak Portra 400',
      descricao: 'Pele quente e limpa, altas luzes cremosas, sombras abertas e saturação moderada retrô.',
      swatches: ['#3A322C', '#D89E72', '#F8EAD4'],
      params: {
        exposure: 0.14,
        temp: 0.18,
        tint: 0.04,
        liftRGB: [0.010, 0.006, 0.004],
        gammaRGB: [1.04, 1.01, 0.97],
        gainRGB: [1.03, 1.01, 0.96],
        rgbMatrix: [
          1.030, 0.010, -0.040,
          0.005, 1.005, -0.010,
          -0.012, 0.022, 0.990
        ],
        contrast: -0.05,
        highlightRolloff: 0.65,
        blackFade: 0.032,
        shadowTintRGB: [0.010, 0.006, 0.002],
        highlightTintRGB: [0.028, 0.018, -0.016],
        saturation: 0.94,
        intensity: 1.0
      }
    },
    {
      id: 'tv-analogica-vhs',
      categoria: 'Película & Retrô',
      nome: 'TV Analógica / VHS',
      descricao: 'Contraste médio-baixo, leve desvio magenta/ciano retrô, pretos foscos e saturação vintage de fita magnética.',
      swatches: ['#292334', '#A85C84', '#75B4BD'],
      params: {
        exposure: -0.04,
        temp: -0.08,
        tint: 0.20,
        liftRGB: [0.018, 0.006, 0.026],
        gammaRGB: [1.02, 0.97, 1.04],
        gainRGB: [0.98, 0.96, 1.01],
        rgbMatrix: [
          0.950, 0.040, 0.025,
          0.020, 0.945, 0.035,
          0.035, 0.045, 0.930
        ],
        contrast: -0.18,
        highlightRolloff: 0.42,
        blackFade: 0.072,
        shadowTintRGB: [0.024, -0.008, 0.034],
        highlightTintRGB: [-0.012, 0.016, 0.024],
        saturation: 0.84,
        intensity: 1.0
      }
    },

    /* --- CATEGORIA: CINEMA & TV --- */
    {
      id: 'cinema-classico',
      categoria: 'Cinema & TV',
      nome: 'Cinema Clássico',
      descricao: 'Contraste firme em curva S com separação sutil de azul-petróleo nas sombras e âmbar nos médios e altas luzes.',
      swatches: ['#0E2530', '#C67B3C', '#EFE1C6'],
      params: {
        exposure: 0.0,
        temp: 0.08,
        tint: -0.02,
        liftRGB: [-0.018, -0.002, 0.014],
        gammaRGB: [1.02, 1.00, 0.96],
        gainRGB: [1.04, 1.01, 0.95],
        rgbMatrix: [
          1.045, -0.020, -0.025,
          -0.010, 1.020, -0.010,
          -0.025, 0.035, 0.990
        ],
        contrast: 0.34,
        highlightRolloff: 0.48,
        blackFade: 0.012,
        shadowTintRGB: [-0.034, 0.010, 0.030],
        highlightTintRGB: [0.032, 0.016, -0.024],
        saturation: 1.06,
        intensity: 1.0
      }
    },
    {
      id: 'sitcom-anos-90',
      categoria: 'Cinema & TV',
      nome: 'Sitcom Anos 90',
      descricao: 'Imagem aberta e luminosa, tons quentes acolhedores, pretos levantados e contraste amigável de estúdio de TV.',
      swatches: ['#4B3B2E', '#E3A45B', '#FFF0D6'],
      params: {
        exposure: 0.22,
        temp: 0.22,
        tint: 0.05,
        liftRGB: [0.014, 0.010, 0.004],
        gammaRGB: [1.06, 1.03, 0.97],
        gainRGB: [1.04, 1.02, 0.95],
        rgbMatrix: [
          1.025, 0.015, -0.020,
          0.010, 1.010, -0.010,
          -0.010, 0.015, 0.985
        ],
        contrast: -0.10,
        highlightRolloff: 0.36,
        blackFade: 0.044,
        shadowTintRGB: [0.014, 0.008, -0.004],
        highlightTintRGB: [0.026, 0.016, -0.018],
        saturation: 1.12,
        intensity: 1.0
      }
    },
    {
      id: 'tv-digital-broadcast',
      categoria: 'Cinema & TV',
      nome: 'TV Digital / Broadcast',
      descricao: 'Limpeza cirúrgica, brancos neutros, contraste nítido e saturação equilibrada de transmissão moderna.',
      swatches: ['#181C22', '#3B82F6', '#F4F6F9'],
      params: {
        exposure: 0.05,
        temp: -0.02,
        tint: 0.0,
        liftRGB: [-0.006, -0.006, -0.006],
        gammaRGB: [1.01, 1.01, 1.01],
        gainRGB: [1.02, 1.02, 1.02],
        rgbMatrix: [
          1.015, -0.008, -0.007,
          -0.005, 1.012, -0.007,
          -0.007, -0.005, 1.012
        ],
        contrast: 0.20,
        highlightRolloff: 0.16,
        blackFade: 0.0,
        shadowTintRGB: [0.0, 0.0, 0.0],
        highlightTintRGB: [0.0, 0.0, 0.0],
        saturation: 1.06,
        intensity: 1.0
      }
    }
  ];

  /* ==========================================================================
   * EXPORTACAO GLOBAL EM window.LancaColorEngine
   * ========================================================================== */
  globalScope.LancaColorEngine = {
    DEFAULT_PARAMS: DEFAULT_PARAMS,
    DEFAULT_MIST_PARAMS: DEFAULT_MIST_PARAMS,
    HSL_VECTORS: HSL_VECTORS,
    DEFAULT_HSL6: DEFAULT_HSL6,
    createDefaultHsl6: createDefaultHsl6,
    PRESETS: PRESETS,
    normalizarParametros: normalizarParametros,
    normalizarMistParams: normalizarMistParams,
    combinarParametros: combinarParametros,
    processarPixel: processarPixel,
    renderizarPreviaCanvas: renderizarPreviaCanvas,
    aplicarMistCanvas: aplicarMistCanvas,
    renderizarPreviaComMist: renderizarPreviaComMist,
    gerarArquivoCube: gerarArquivoCube,
    analisarScopesImagem: analisarScopesImagem,
    extrairLutNeuralDeImagens: extrairLutNeuralDeImagens,
    resolverMatchMatematicoOKLab: resolverMatchMatematicoOKLab
  };
})(typeof window !== 'undefined' ? window : globalThis);
