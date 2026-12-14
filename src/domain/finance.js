// Aritmética financeira exata:
// - Saldos e custos em CENTAVOS inteiros (1 BRL = 100 centavos)
// - Proventos unitários em MICRO-BRL inteiros (1 BRL = 100.000 micro-BRL; 1 centavo = 1.000 micro-BRL)

export const CDB_MONTHLY_RATE_NUM = 8;
export const CDB_MONTHLY_RATE_DEN = 1000; // 0,8% = 0,008

export const POUPANCA_MONTHLY_RATE_NUM = 5;
export const POUPANCA_MONTHLY_RATE_DEN = 1000; // 0,5% = 0,005

export const TAX_RATE_NUM = 15;
export const TAX_RATE_DEN = 100; // 15% imposto educativo sobre lucro líquido de prejuízos

export function calcInterestCentavos(principalCentavos, rateNum, rateDen) {
  if (principalCentavos <= 0) return 0;
  return Math.round((principalCentavos * rateNum) / rateDen);
}

export function calcPositionDividendCentavos(quantity, divMicro) {
  if (!quantity || quantity <= 0 || !divMicro || divMicro <= 0) return 0;
  // quantity * divMicro / 1000 = centavos
  return Math.round((quantity * divMicro) / 1000);
}

export function calcAveragePriceCentavos(totalCostCentavos, quantity) {
  if (!quantity || quantity <= 0) return 0;
  return Math.round(totalCostCentavos / quantity);
}

export function calcDyBps(divMicro, priceCentavos) {
  if (!priceCentavos || priceCentavos <= 0) return 0;
  // DY = (divMicro / 100000) / (priceCentavos / 100) = divMicro / (priceCentavos * 1000)
  // In basis points (1% = 100 bps, 100% = 10000 bps):
  return Math.round((divMicro * 10) / priceCentavos);
}

export function computePlayerSummary(player, marketAssetsMap) {
  const cdbInterest = calcInterestCentavos(player.cdbCentavos, CDB_MONTHLY_RATE_NUM, CDB_MONTHLY_RATE_DEN);
  const poupancaInterest = calcInterestCentavos(player.poupancaCentavos, POUPANCA_MONTHLY_RATE_NUM, POUPANCA_MONTHLY_RATE_DEN);
  const interestTotalB = cdbInterest + poupancaInterest;

  let dividendsTotalC = 0;
  let totalInvestedCentavos = 0;
  let currentPortfolioValueCentavos = 0;

  const enrichedHoldings = (player.holdings || []).map(h => {
    const asset = marketAssetsMap.get(h.ticker);
    const currentDivMicro = asset ? asset.divMicro : h.divMicro;
    const currentPriceCentavos = asset ? asset.price : h.avgPriceCentavos;
    const posDivCentavos = calcPositionDividendCentavos(h.quantity, currentDivMicro);
    const posValueCentavos = h.quantity * currentPriceCentavos;
    const avgPriceCentavos = calcAveragePriceCentavos(h.totalCostCentavos, h.quantity);

    dividendsTotalC += posDivCentavos;
    totalInvestedCentavos += h.totalCostCentavos;
    currentPortfolioValueCentavos += posValueCentavos;

    return {
      ...h,
      name: asset ? asset.name : h.name,
      kind: asset ? asset.kind : h.kind,
      sector: asset ? asset.sector : h.sector,
      currentPriceCentavos,
      currentDivMicro,
      avgPriceCentavos,
      posDivCentavos,
      posValueCentavos
    };
  });

  const passiveIncomeD = interestTotalB + dividendsTotalC;
  const totalIncomeE = player.salaryCentavos + passiveIncomeD;

  const fixedExpenses =
    player.expenses.imposto_renda +
    player.expenses.inss +
    player.expenses.servicos +
    player.expenses.alimentacao +
    player.expenses.cartao_credito +
    player.expenses.veiculos;

  const dependentsExpense = player.dependentsCount * player.dependentUnitCostCentavos;
  const totalExpensesF = fixedExpenses + player.miscExpenseCentavos + dependentsExpense;

  const monthlyCashFlowG = totalIncomeE - totalExpensesF;
  const hasPendingDebt = (player.pendingGoods || []).some(g => g.status === 'pending');
  const isWinner = passiveIncomeD > totalExpensesF && !hasPendingDebt;

  return {
    salaryA: player.salaryCentavos,
    cdbInterest,
    poupancaInterest,
    interestTotalB,
    dividendsTotalC,
    passiveIncomeD,
    totalIncomeE,
    fixedExpenses,
    miscExpense: player.miscExpenseCentavos,
    dependentsCount: player.dependentsCount,
    dependentUnitCost: player.dependentUnitCostCentavos,
    dependentsExpense,
    totalExpensesF,
    monthlyCashFlowG,
    totalInvestedCentavos,
    currentPortfolioValueCentavos,
    holdings: enrichedHoldings,
    hasPendingDebt,
    isWinner
  };
}

export function validateLotRule(kind, quantity) {
  if (!Number.isInteger(quantity) || quantity <= 0) {
    return { ok: false, reason: 'A quantidade deve ser um número inteiro positivo.' };
  }
  if (kind === 'acoes' && quantity % 1000 !== 0) {
    return { ok: false, reason: 'Ações devem ser negociadas em lotes de 1.000 unidades, por regra do jogo.' };
  }
  return { ok: true };
}

export function previewBuy(player, asset, quantity, sourceAccount, offerPriceCentavos) {
  const lotCheck = validateLotRule(asset.kind, quantity);
  const priceCentavos = offerPriceCentavos ?? asset.price;
  const totalCostCentavos = quantity > 0 ? quantity * priceCentavos : 0;
  const addedMonthlyDivCentavos = quantity > 0 ? calcPositionDividendCentavos(quantity, asset.divMicro) : 0;

  const availableCentavos =
    sourceAccount === 'cdb' ? player.cdbCentavos :
    sourceAccount === 'poupanca' ? player.poupancaCentavos :
    sourceAccount === 'caixa' ? player.caixaCentavos : 0;

  const unitStep = asset.kind === 'acoes' ? 1000 : 1;
  const stepCost = unitStep * priceCentavos;
  const maxSteps = stepCost > 0 ? Math.floor(availableCentavos / stepCost) : 0;
  const maxQuantityAffordable = maxSteps * unitStep;

  let blockReason = null;
  if (!lotCheck.ok) {
    blockReason = lotCheck.reason;
  } else if (!['caixa', 'cdb', 'poupanca'].includes(sourceAccount)) {
    blockReason = 'Selecione uma conta de origem válida (Caixa, CDB ou Poupança).';
  } else if (totalCostCentavos > availableCentavos) {
    blockReason = `Saldo insuficiente na conta ${sourceAccount.toUpperCase()} para esta compra.`;
  }

  return {
    ticker: asset.ticker,
    kind: asset.kind,
    priceCentavos,
    quantity,
    totalCostCentavos,
    addedMonthlyDivCentavos,
    sourceAccount,
    availableCentavos,
    maxQuantityAffordable,
    canBuy: blockReason === null,
    blockReason
  };
}

export function previewSell(player, asset, quantity) {
  const holding = (player.holdings || []).find(h => h.ticker === asset.ticker);
  const ownedQty = holding ? holding.quantity : 0;
  const avgPriceCentavos = holding ? calcAveragePriceCentavos(holding.totalCostCentavos, holding.quantity) : 0;
  const currentPriceCentavos = asset.price;

  if (!holding || ownedQty <= 0) {
    return { canSell: false, blockReason: 'Você não possui posição neste ativo.', ownedQty: 0 };
  }
  if (!Number.isInteger(quantity) || quantity <= 0) {
    return { canSell: false, blockReason: 'Informe uma quantidade inteira maior que zero.', ownedQty };
  }
  if (quantity > ownedQty) {
    return { canSell: false, blockReason: `Quantidade excede sua posição atual (${ownedQty}).`, ownedQty };
  }
  if (asset.kind === 'acoes' && quantity !== ownedQty && quantity % 1000 !== 0) {
    return { canSell: false, blockReason: 'Vendas parciais de ações devem ocorrer em lotes de 1.000 unidades.', ownedQty };
  }

  const grossProceedsCentavos = quantity * currentPriceCentavos;
  // Proportional historical cost
  const proportionalCostCentavos = quantity === ownedQty
    ? holding.totalCostCentavos
    : Math.round((holding.totalCostCentavos * quantity) / ownedQty);

  const rawProfitOrLossCentavos = grossProceedsCentavos - proportionalCostCentavos;
  const carryLossBefore = player.accumulatedLossCentavos || 0;

  let compensatedLossCentavos = 0;
  let taxableProfitCentavos = 0;
  let taxCentavos = 0;
  let carryLossAfter = carryLossBefore;

  if (rawProfitOrLossCentavos > 0) {
    compensatedLossCentavos = Math.min(rawProfitOrLossCentavos, carryLossBefore);
    taxableProfitCentavos = rawProfitOrLossCentavos - compensatedLossCentavos;
    carryLossAfter = carryLossBefore - compensatedLossCentavos;
    taxCentavos = Math.round((taxableProfitCentavos * TAX_RATE_NUM) / TAX_RATE_DEN);
  } else if (rawProfitOrLossCentavos < 0) {
    carryLossAfter = carryLossBefore + Math.abs(rawProfitOrLossCentavos);
  }

  const netProceedsCentavos = grossProceedsCentavos - taxCentavos;
  const priceDiffCentavos = currentPriceCentavos - avgPriceCentavos;
  const priceDiffPct = avgPriceCentavos > 0 ? ((currentPriceCentavos - avgPriceCentavos) / avgPriceCentavos) * 100 : 0;

  return {
    canSell: true,
    blockReason: null,
    ticker: asset.ticker,
    kind: asset.kind,
    ownedQty,
    sellQty: quantity,
    remainingQty: ownedQty - quantity,
    avgPriceCentavos,
    currentPriceCentavos,
    quoteVersion: asset.quoteVersion || 1,
    priceDiffCentavos,
    priceDiffPct,
    grossProceedsCentavos,
    proportionalCostCentavos,
    rawProfitOrLossCentavos,
    carryLossBefore,
    compensatedLossCentavos,
    taxableProfitCentavos,
    taxCentavos,
    netProceedsCentavos,
    carryLossAfter,
    taxDisclaimer: 'Regra educativa do jogo: 15% sobre o lucro após compensação de prejuízos acumulados (ações e FIIs). Não reproduz a legislação tributária real.'
  };
}
