import { ATIVOS_INICIAIS } from '../catalog/index.js';

export const MARKET_SCENARIOS = {
  lateral: { label: 'Lateral', minBps: -120, maxBps: 120, biasBps: 0 },
  alta: { label: 'Alta', minBps: -50, maxBps: 220, biasBps: 70 },
  queda: { label: 'Queda', minBps: -220, maxBps: 50, biasBps: -70 },
  alta_forte: { label: 'Alta Forte', minBps: 50, maxBps: 350, biasBps: 180 },
  queda_forte: { label: 'Queda Forte', minBps: -350, maxBps: -50, biasBps: -180 },
  ciclos: { label: 'Ciclos', minBps: -250, maxBps: 250, biasBps: 0 }
};

// Sensibilidade de proventos por setor em eventos de crise (incomeImpact === 'earnings')
// Extraído diretamente da calibragem auditada em 06_Efeitos_Exemplos_Por_Carta.json
const SECTOR_EARNINGS_SENSITIVITY = {
  'acoes:bancos': 1.0,
  'acoes:commodities': 1.2,
  'acoes:eletricas': 0.4,
  'acoes:seguros': 0.8,
  'fiis:papel': 1.0,
  'fiis:lajes': 1.0,
  'fiis:agro': 1.0,
  'fiis:logistica': 0.5,
  'fiis:hibrido': 0.8,
  'fiis:hospital': 0.5,
  'fiis:outros': 0.8,
  'fiis:shoppings': 1.8
};

export function createInitialMarketState() {
  const assets = {};
  for (const a of ATIVOS_INICIAIS) {
    assets[a.ticker] = {
      ticker: a.ticker,
      name: a.name,
      kind: a.kind,
      sector: a.sector,
      price: a.price,
      anchorPrice: a.price,
      previousPrice: a.price,
      divMicro: a.divMicro,
      source: a.source,
      changeBps: 0,
      quoteVersion: 1,
      distributionReview: null
    };
  }
  return {
    scenario: 'lateral',
    cycleStep: 0,
    lastTickAt: Date.now(),
    assets
  };
}

// Aplica teto educativo de DY na referência do evento:
// - Ações: máximo 2,85% a.m. na referência do evento (para suportar +5%/-5% mantendo teto final <= 3,0%)
// - FIIs: máximo 1,425% a.m. na referência do evento (para suportar -5% mantendo teto final <= 1,5%)
export function calibrateDividendIfNeeded(kind, newPriceCentavos, proposedDivMicro, reason) {
  const maxEventDy = kind === 'fiis' ? 0.01425 : 0.0285;
  // divMicro / (newPriceCentavos * 1000) <= maxEventDy
  const maxAllowedDivMicro = Math.floor(newPriceCentavos * 1000 * maxEventDy);
  if (proposedDivMicro > maxAllowedDivMicro) {
    return {
      divMicro: maxAllowedDivMicro,
      calibrated: true,
      review: {
        reason,
        before: proposedDivMicro,
        after: maxAllowedDivMicro,
        at: Date.now(),
        calibration: true
      }
    };
  }
  return {
    divMicro: proposedDivMicro,
    calibrated: false,
    review: null
  };
}

// Aplica variação de carta de mercado (FATOS/CORINGA) estabelecendo nova âncora (anchorPrice)
export function applyCardMarketImpact(marketState, { cardId, tickers, percent, incomeImpact }) {
  const effects = [];
  const offerPrices = {};
  const changedAssets = [];

  for (const ticker of tickers) {
    const asset = marketState.assets[ticker];
    if (!asset) continue;

    const beforePrice = asset.price;
    const beforeDiv = asset.divMicro;
    const afterPrice = Math.max(100, Math.round(beforePrice * (1 + percent / 100)));

    let targetDiv = beforeDiv;
    if (percent < 0 && incomeImpact === 'earnings') {
      const key = `${asset.kind}:${asset.sector}`;
      const ratio = SECTOR_EARNINGS_SENSITIVITY[key] ?? 1.0;
      const divPctChange = (percent / 100) * ratio;
      targetDiv = Math.max(100, Math.round(beforeDiv * (1 + divPctChange)));
    }

    const cal = calibrateDividendIfNeeded(asset.kind, afterPrice, targetDiv, cardId);
    const changeBps = beforePrice > 0 ? Math.round(((afterPrice - beforePrice) / beforePrice) * 10000) : 0;

    asset.previousPrice = beforePrice;
    asset.price = afterPrice;
    asset.anchorPrice = afterPrice; // Nova referência de âncora
    asset.divMicro = cal.divMicro;
    asset.source = cardId;
    asset.changeBps = changeBps;
    asset.quoteVersion = (asset.quoteVersion || 1) + 1;
    if (cal.calibrated) {
      asset.distributionReview = cal.review;
    } else if (targetDiv !== beforeDiv) {
      asset.distributionReview = {
        reason: cardId,
        before: beforeDiv,
        after: cal.divMicro,
        at: Date.now(),
        calibration: false
      };
    } else {
      asset.distributionReview = null;
    }

    effects.push({
      ticker,
      before: beforePrice,
      after: afterPrice,
      divBefore: beforeDiv,
      divAfter: cal.divMicro,
      calibration: cal.calibrated
    });
    offerPrices[ticker] = afterPrice;
    changedAssets.push({ ...asset });
  }

  return { effects, offerPrices, changedAssets };
}

// Aplica oferta direta (APD / FII / FATOS de oportunidade única) com preço e dividendo fixos da carta
export function applyDirectOfferCard(marketState, { cardId, ticker, priceCentavos, divMicro }) {
  const asset = marketState.assets[ticker];
  if (!asset) return null;

  const beforePrice = asset.price;
  const beforeDiv = asset.divMicro;
  const changeBps = beforePrice > 0 ? Math.round(((priceCentavos - beforePrice) / beforePrice) * 10000) : 0;

  asset.previousPrice = beforePrice;
  asset.price = priceCentavos;
  asset.anchorPrice = priceCentavos; // Nova referência de âncora
  asset.divMicro = divMicro;
  asset.source = cardId;
  asset.changeBps = changeBps;
  asset.quoteVersion = (asset.quoteVersion || 1) + 1;
  asset.distributionReview = beforeDiv !== divMicro
    ? { reason: cardId, before: beforeDiv, after: divMicro, at: Date.now(), calibration: false }
    : null;

  return {
    effects: [{
      ticker,
      before: beforePrice,
      after: priceCentavos,
      divBefore: beforeDiv,
      divAfter: divMicro,
      calibration: false
    }],
    offerPrices: { [ticker]: priceCentavos },
    changedAssets: [{ ...asset }]
  };
}

// Oscilação automática periódica estritamente limitada a ±5% da referência mais recente (anchorPrice)
// Nunca acumula quedas ou altas exponenciais fora da banda [0.95 * anchorPrice, 1.05 * anchorPrice]
export function tickMarketQuotes(marketState, rng = Math.random) {
  const scenarioCfg = MARKET_SCENARIOS[marketState.scenario] || MARKET_SCENARIOS.lateral;
  marketState.cycleStep = (marketState.cycleStep || 0) + 1;

  let cycleOffsetBps = 0;
  if (marketState.scenario === 'ciclos') {
    // Onda senoidal suave entre -250 bps e +250 bps
    cycleOffsetBps = Math.round(Math.sin(marketState.cycleStep * 0.45) * 250);
  }

  const updated = [];
  for (const ticker of Object.keys(marketState.assets)) {
    const asset = marketState.assets[ticker];
    const anchor = asset.anchorPrice || asset.price;
    const minPrice = Math.max(100, Math.round(anchor * 0.95));
    const maxPrice = Math.max(minPrice, Math.round(anchor * 1.05));

    // Passo incremental pequeno em torno da âncora
    const span = scenarioCfg.maxBps - scenarioCfg.minBps;
    const stepBps = scenarioCfg.minBps + Math.round(rng() * span) + cycleOffsetBps;
    const candidatePrice = Math.round(asset.price * (1 + stepBps / 10000));
    const clampedPrice = Math.min(maxPrice, Math.max(minPrice, candidatePrice));

    if (clampedPrice !== asset.price) {
      asset.previousPrice = asset.price;
      asset.price = clampedPrice;
      asset.changeBps = Math.round(((clampedPrice - anchor) / anchor) * 10000);
      asset.quoteVersion = (asset.quoteVersion || 1) + 1;
      updated.push({ ...asset });
    }
  }

  marketState.lastTickAt = Date.now();
  return updated;
}
