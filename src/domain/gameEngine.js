import {
  PROFISSOES,
  PROFISSOES_MAP,
  CARTAS_CATALOGO,
  CARTAS_MAP,
  TABULEIRO_CASAS,
  getCardImageUrl,
  parseBRLToCentavos,
  parseBRLToMicro
} from '../catalog/index.js';
import {
  computePlayerSummary,
  previewBuy,
  previewSell,
  calcPositionDividendCentavos
} from './finance.js';
import {
  createInitialMarketState,
  applyCardMarketImpact,
  applyDirectOfferCard
} from '../market/tickerEngine.js';

export function createInitialRoomState({ roomId, presenterKey, inviteCode, maxPlayers }) {
  const clampedMax = Math.max(1, Math.min(50, Number(maxPlayers) || 50));
  return {
    roomId,
    presenterKey,
    inviteCode,
    maxPlayers: clampedMax,
    status: 'open', // 'open' | 'closed_entries' | 'ended'
    createdAt: Date.now(),
    roundNumber: 0,
    started: false,
    pawnPosition: 0,
    lastDice: null,
    lastMoveInfo: null,
    activeCategory: TABULEIRO_CASAS[0].type,
    activeSquareName: TABULEIRO_CASAS[0].name,
    activeCardEvent: null,
    drawnCardIdsByCategory: {},
    processedOpIds: [],
    market: createInitialMarketState(),
    players: {}, // playerId -> playerObj
    seatOrder: [] // array of playerIds in slot order
  };
}

export function drawRandomProfession(rng = Math.random) {
  const idx = Math.floor(rng() * PROFISSOES.length);
  return PROFISSOES[idx];
}

export function createPlayerRecord({ playerId, seatNumber, name, token, professionObj }) {
  const prof = professionObj;
  const cdbCentavos = Math.round(prof.cdb_inicial * 100);
  const poupancaCentavos = Math.round(prof.poupanca_inicial * 100);
  const salaryCentavos = Math.round(prof.salario * 100);
  const abonoCentavos = Math.round(prof.abono * 100);
  const feriasCentavos = Math.round(prof.ferias * 100);
  const dependentUnitCostCentavos = Math.round(prof.custo_por_dependente * 100);
  const initialCashCentavos = Math.round(prof.caixa_inicial * 100);

  const expenses = {
    imposto_renda: Math.round(prof.despesas.imposto_renda * 100),
    inss: Math.round(prof.despesas.inss * 100),
    servicos: Math.round(prof.despesas.servicos * 100),
    alimentacao: Math.round(prof.despesas.alimentacao * 100),
    cartao_credito: Math.round(prof.despesas.cartao_credito * 100),
    veiculos: Math.round(prof.despesas.veiculos * 100)
  };

  const player = {
    playerId,
    seatNumber,
    name: String(name).trim(),
    token,
    profession: prof.profissao,
    presence: 'present', // 'present' | 'away'
    joinedAt: Date.now(),
    salaryCentavos,
    abonoCentavos,
    feriasCentavos,
    caixaCentavos: initialCashCentavos,
    cdbCentavos,
    poupancaCentavos,
    expenses,
    dependentUnitCostCentavos,
    dependentsCount: 0,
    miscExpenseCentavos: 0,
    accumulatedLossCentavos: 0,
    holdings: [], // { ticker, name, kind, sector, quantity, totalCostCentavos, avgPriceCentavos, divMicro }
    goods: [], // { id, cardId, nome, custoCentavos, vendavel, valorRevendaCentavos, acquiredAt, sold }
    pendingGoods: [], // { id, cardId, nome, custoCentavos, vendavel, valorRevendaCentavos, createdAt, status: 'pending'|'paid' }
    victoryCelebrated: false,
    history: [
      {
        id: `init-${playerId}`,
        at: Date.now(),
        round: 0,
        type: 'ativacao',
        title: `Ativação — ${prof.profissao}`,
        detail: `Profissão sorteada: ${prof.profissao}. Crédito inicial de fluxo de caixa aplicado uma única vez.`,
        caixaDelta: initialCashCentavos,
        cdbDelta: 0,
        poupancaDelta: 0,
        passiveDelta: 0,
        expenseDelta: 0,
        cashFlowDelta: 0
      }
    ]
  };

  return player;
}

function getMarketAssetsMap(room) {
  return new Map(Object.entries(room.market.assets));
}

function recordHistory(player, room, entry) {
  const mMap = getMarketAssetsMap(room);
  const summary = computePlayerSummary(player, mMap);
  player.history.unshift({
    id: entry.id || `hist-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    at: Date.now(),
    round: room.roundNumber,
    type: entry.type,
    title: entry.title,
    detail: entry.detail,
    caixaDelta: entry.caixaDelta || 0,
    cdbDelta: entry.cdbDelta || 0,
    poupancaDelta: entry.poupancaDelta || 0,
    passiveAfter: summary.passiveIncomeD,
    expensesAfter: summary.totalExpensesF,
    cashFlowAfter: summary.monthlyCashFlowG,
    caixaAfter: player.caixaCentavos,
    cdbAfter: player.cdbCentavos,
    poupancaAfter: player.poupancaCentavos
  });
  if (player.history.length > 200) {
    player.history.length = 200;
  }
}

export function getPresentPlayers(room) {
  return room.seatOrder
    .map(id => room.players[id])
    .filter(p => p && p.presence === 'present');
}

export function hasAnyPendingDebt(room) {
  return Object.values(room.players).some(p =>
    (p.pendingGoods || []).some(g => g.status === 'pending')
  );
}

// Tenta quitar pendências obrigatórias de bens materiais automaticamente assim que houver saldo no CDB
export function settlePendingGoodsIfPossible(player, room) {
  const settled = [];
  for (const item of player.pendingGoods || []) {
    if (item.status === 'pending' && player.cdbCentavos >= item.custoCentavos) {
      player.cdbCentavos -= item.custoCentavos;
      item.status = 'paid';
      item.paidAt = Date.now();
      player.goods.push({
        id: item.id,
        cardId: item.cardId,
        nome: item.nome,
        custoCentavos: item.custoCentavos,
        vendavel: item.vendavel,
        valorRevendaCentavos: item.valorRevendaCentavos,
        acquiredAt: Date.now(),
        sold: false
      });
      settled.push(item);
      recordHistory(player, room, {
        type: 'bem_quitado',
        title: `Bem quitado automaticamente: ${item.nome}`,
        detail: `Débito integral de ${(item.custoCentavos / 100).toFixed(2)} BRL no CDB após recomposição de saldo. Rendimento mensal do CDB reduzido proporcionalmente.`,
        cdbDelta: -item.custoCentavos
      });
    }
  }
  return settled;
}

export function checkAndMarkVictory(player, room) {
  const summary = computePlayerSummary(player, getMarketAssetsMap(room));
  if (summary.isWinner && !player.victoryCelebrated) {
    player.victoryCelebrated = true;
    return true;
  }
  return false;
}

// Movimentação do peão compartilhado com 3 dados
export function rollDiceAndMove(room, { dice, targetPosition } = {}) {
  if (room.status === 'ended') {
    throw new Error('O evento já foi encerrado.');
  }
  if (hasAnyPendingDebt(room)) {
    throw new Error('Há pendência obrigatória de Bens Materiais aguardando quitação no CDB antes de mover o peão.');
  }

  let d1, d2, d3;
  if (Array.isArray(dice) && dice.length === 3) {
    [d1, d2, d3] = dice.map(n => Math.max(1, Math.min(6, Math.round(Number(n)))));
  } else {
    d1 = 1 + Math.floor(Math.random() * 6);
    d2 = 1 + Math.floor(Math.random() * 6);
    d3 = 1 + Math.floor(Math.random() * 6);
  }

  const diceSum = d1 + d2 + d3;
  const startPos = room.pawnPosition;
  const totalSquares = TABULEIRO_CASAS.length; // 28

  let rawLandedPos;
  let stepsMoved;
  if (typeof targetPosition === 'number' && Number.isInteger(targetPosition) && targetPosition >= 0 && targetPosition < totalSquares) {
    rawLandedPos = targetPosition;
    stepsMoved = (rawLandedPos - startPos + totalSquares) % totalSquares;
    if (stepsMoved === 0) stepsMoved = totalSquares;
  } else {
    stepsMoved = diceSum;
    rawLandedPos = (startPos + stepsMoved) % totalSquares;
  }

  // Regra: Depois de iniciado o jogo, nunca deve terminar um movimento em Início (posição 0).
  // Se isso ocorrer, avançar uma casa extra (posição 1) e explicar o ajuste na interface.
  let adjustedFromInicio = false;
  let finalPos = rawLandedPos;
  if (finalPos === 0) {
    finalPos = 1;
    stepsMoved += 1;
    adjustedFromInicio = true;
  }

  // Verifica passagem ou parada na casa PAGAMENTO (posição 24)
  let passedOrLandedPagamento = false;
  for (let s = 1; s <= stepsMoved; s++) {
    const pos = (startPos + s) % totalSquares;
    if (TABULEIRO_CASAS[pos].type === 'pagamento') {
      passedOrLandedPagamento = true;
      break;
    }
  }

  room.started = true;
  room.roundNumber += 1;
  room.pawnPosition = finalPos;
  room.lastDice = { values: [d1, d2, d3], sum: diceSum };

  const landedSquare = TABULEIRO_CASAS[finalPos];
  room.activeCategory = landedSquare.type;
  room.activeSquareName = landedSquare.name;
  // Encerra oferta anterior ao avançar de casa
  room.activeCardEvent = null;

  const presentPlayers = getPresentPlayers(room);
  const autoEffects = [];

  // 1. Pagamento ao passar ou parar (uma única vez por passagem)
  if (passedOrLandedPagamento) {
    const mMap = getMarketAssetsMap(room);
    for (const p of presentPlayers) {
      const sum = computePlayerSummary(p, mMap);
      const cf = sum.monthlyCashFlowG;
      p.caixaCentavos += cf;
      recordHistory(p, room, {
        type: 'pagamento',
        title: landedSquare.type === 'pagamento' ? 'Parada em Pagamento' : 'Passagem por Pagamento',
        detail: cf >= 0
          ? `Recebimento do fluxo de caixa mensal: +${(cf / 100).toFixed(2)} BRL.`
          : `Déficit mensal descontado do caixa: ${(cf / 100).toFixed(2)} BRL.`,
        caixaDelta: cf
      });
      checkAndMarkVictory(p, room);
    }
    autoEffects.push({
      type: 'pagamento',
      title: 'Dia de Pagamento',
      description: `Fluxo de caixa mensal aplicado uma única vez a ${presentPlayers.length} participante(s) presente(s).`
    });
  }

  // 2. Casas automáticas ao parar: Abono, Férias, Filho(a), Auditoria
  if (landedSquare.type === 'abono') {
    for (const p of presentPlayers) {
      p.caixaCentavos += p.abonoCentavos;
      recordHistory(p, room, {
        type: 'abono',
        title: 'Abono da Profissão',
        detail: `Recebimento eventual de abono no caixa: +${(p.abonoCentavos / 100).toFixed(2)} BRL.`,
        caixaDelta: p.abonoCentavos
      });
      checkAndMarkVictory(p, room);
    }
    autoEffects.push({
      type: 'abono',
      cardId: 'ABO-01',
      title: 'Abono Recebido',
      description: 'Abono da profissão creditado no caixa de todos os participantes presentes.'
    });
  } else if (landedSquare.type === 'ferias') {
    for (const p of presentPlayers) {
      p.caixaCentavos += p.feriasCentavos;
      recordHistory(p, room, {
        type: 'ferias',
        title: 'Férias da Profissão',
        detail: `Recebimento eventual de férias no caixa: +${(p.feriasCentavos / 100).toFixed(2)} BRL (sem perda de turno).`,
        caixaDelta: p.feriasCentavos
      });
      checkAndMarkVictory(p, room);
    }
    autoEffects.push({
      type: 'ferias',
      cardId: 'FER-01',
      title: 'Férias Recebidas',
      description: 'Férias da profissão creditadas no caixa de todos os participantes presentes.'
    });
  } else if (landedSquare.type === 'child') {
    for (const p of presentPlayers) {
      p.dependentsCount += 1;
      recordHistory(p, room, {
        type: 'dependente',
        title: 'Novo(a) Filho(a)',
        detail: `Dependentes: ${p.dependentsCount} (+${(p.dependentUnitCostCentavos / 100).toFixed(2)} BRL/mês nas despesas).`
      });
    }
    autoEffects.push({
      type: 'child',
      title: 'Filho(a) (+1 Dependente)',
      description: 'Acrescentado 1 dependente e atualizado o custo mensal de cada participante presente.'
    });
  } else if (landedSquare.type === 'auditoria') {
    for (const p of presentPlayers) {
      recordHistory(p, room, {
        type: 'auditoria',
        title: 'Auditoria do Demonstrativo',
        detail: 'Conferência educativa realizada sem multa ou movimentação financeira.'
      });
    }
    autoEffects.push({
      type: 'auditoria',
      cardId: 'AUD-01',
      title: 'Auditoria do Demonstrativo',
      description: 'Conferência educativa liberada para todos os participantes presentes.'
    });
  }

  room.lastMoveInfo = {
    round: room.roundNumber,
    dice: [d1, d2, d3],
    diceSum,
    fromPosition: startPos,
    landedPosition: finalPos,
    squareName: landedSquare.name,
    squareType: landedSquare.type,
    adjustedFromInicio,
    adjustmentNote: adjustedFromInicio
      ? `Soma dos dados: ${diceSum}. O movimento cairia em INÍCIO e avançou automaticamente 1 casa extra para ${landedSquare.name}.`
      : null,
    passedOrLandedPagamento,
    autoEffects
  };

  return room.lastMoveInfo;
}

export function drawNextCardForCategory(room, category) {
  const cat = category || room.activeCategory;
  const pool = CARTAS_CATALOGO.filter(c => c.category === cat);
  if (pool.length === 0) {
    throw new Error(`Não há cartas cadastradas para a categoria "${cat}".`);
  }
  const used = new Set(room.drawnCardIdsByCategory[cat] || []);
  let available = pool.filter(c => !used.has(c.id));
  if (available.length === 0) {
    room.drawnCardIdsByCategory[cat] = [];
    available = pool;
  }
  const chosen = available[Math.floor(Math.random() * available.length)];
  return chosen;
}

// Libera uma carta para a rodada atual e aplica seus efeitos determinísticos
export function releaseCard(room, { cardId, chosenPercent, chosenTicker, chosenSector }) {
  if (room.status === 'ended') {
    throw new Error('O evento já foi encerrado.');
  }
  if (hasAnyPendingDebt(room)) {
    throw new Error('Não é possível liberar outra carta enquanto houver dívida obrigatória de Bens Materiais pendente.');
  }

  const card = CARTAS_MAP.get(cardId);
  if (!card) {
    throw new Error(`Carta "${cardId}" não encontrada no catálogo.`);
  }

  // Exceção intencional INI-01: fluxo inicial já foi creditado na ativação
  if (card.id === 'INI-01' || card.category === 'inicio') {
    throw new Error('A carta Início (INI-01) não pode ser liberada novamente pois o fluxo inicial já ocorre na ativação.');
  }

  // Marca como sorteada
  if (!room.drawnCardIdsByCategory[card.category]) {
    room.drawnCardIdsByCategory[card.category] = [];
  }
  if (!room.drawnCardIdsByCategory[card.category].includes(card.id)) {
    room.drawnCardIdsByCategory[card.category].push(card.id);
  }

  const presentPlayers = getPresentPlayers(room);
  const eligibleIds = presentPlayers.map(p => p.playerId);
  const eventId = `evt-${room.roundNumber}-${Date.now()}`;

  let eventPayload = {
    id: eventId,
    round: room.roundNumber,
    cardId: card.id,
    category: card.category,
    tag: card.tag || card.category.toUpperCase(),
    titulo: card.titulo || card.empresa || card.fundo || card.nome || card.id,
    narrativa: card.narrativa || card.observacao || '',
    destaque: card.destaque || '',
    observacao: card.observacao || '',
    imageUrl: getCardImageUrl(card),
    at: Date.now(),
    status: 'open', // 'open' | 'closed'
    eligibleIds,
    decisions: {}, // playerId -> 'bought' | 'passed' | 'done' | 'acknowledged'
    type: 'notice',
    actionTarget: 'statement', // 'buy' | 'expense' | 'dependents' | 'cash' | 'goods' | 'statement'
    assets: [],
    offerPrices: {},
    effects: []
  };

  // 1. APD (Ações) e FIIs (Fundos Imobiliários)
  if (card.category === 'acoes' || card.category === 'fiis') {
    const priceCentavos = parseBRLToCentavos(card.preco || card.cotacao);
    const divMicro = parseBRLToMicro(card.dividendoMensal);
    const res = applyDirectOfferCard(room.market, {
      cardId: card.id,
      ticker: card.ticker,
      priceCentavos,
      divMicro
    });
    eventPayload.type = 'market_offer';
    eventPayload.actionTarget = 'buy';
    eventPayload.assets = [card.ticker];
    eventPayload.offerPrices = res.offerPrices;
    eventPayload.effects = res.effects;
    eventPayload.allowBuy = true;
    eventPayload.allowSell = true;
  }

  // 2. FATOS
  else if (card.category === 'fatos') {
    if (card.tag === 'OPORTUNIDADE' || card.tag === 'OPORTUNIDADE · FII') {
      const priceCentavos = card.baseNumerica
        ? Math.round(Number(card.baseNumerica.preco) * 100)
        : parseBRLToCentavos(card.precoOportunidade);
      const divMicro = card.baseNumerica
        ? Math.round(Number(card.baseNumerica.dividendoMensalPorUnidade) * 100000)
        : parseBRLToMicro(card.dividendoMensal);

      const res = applyDirectOfferCard(room.market, {
        cardId: card.id,
        ticker: card.ticker,
        priceCentavos,
        divMicro
      });
      eventPayload.type = 'market_offer';
      eventPayload.actionTarget = 'buy';
      eventPayload.assets = [card.ticker];
      eventPayload.offerPrices = res.offerPrices;
      eventPayload.effects = res.effects;
      eventPayload.allowBuy = true;
      eventPayload.allowSell = true;
    } else if (card.tag === 'RECEITA EXTRA') {
      const amountCentavos = parseBRLToCentavos(card.destaque);
      eventPayload.type = 'personal_income';
      eventPayload.actionTarget = 'cash';
      for (const p of presentPlayers) {
        p.caixaCentavos += amountCentavos;
        eventPayload.decisions[p.playerId] = 'recebido';
        recordHistory(p, room, {
          type: 'receita_extra',
          title: `${card.id}: ${card.titulo}`,
          detail: `Recebimento extraordinário creditado no caixa: +${(amountCentavos / 100).toFixed(2)} BRL.`,
          caixaDelta: amountCentavos
        });
        checkAndMarkVictory(p, room);
      }
    } else if (card.tag === 'REVISÃO DE DIVIDENDO') {
      const newDivMicro = parseBRLToMicro(card.destaque.split(':')[1] || card.destaque);
      const asset = room.market.assets[card.ticker];
      if (asset) {
        const divBefore = asset.divMicro;
        asset.divMicro = newDivMicro;
        asset.source = card.id;
        asset.quoteVersion = (asset.quoteVersion || 1) + 1;
        asset.distributionReview = {
          reason: card.id,
          before: divBefore,
          after: newDivMicro,
          at: Date.now(),
          calibration: false
        };
        eventPayload.type = 'dividend_revision';
        eventPayload.actionTarget = 'statement';
        eventPayload.assets = [card.ticker];
        eventPayload.effects = [{
          ticker: card.ticker,
          before: asset.price,
          after: asset.price,
          divBefore,
          divAfter: newDivMicro,
          calibration: false
        }];
        for (const p of presentPlayers) {
          eventPayload.decisions[p.playerId] = 'atualizado';
          const hasPos = p.holdings.some(h => h.ticker === card.ticker);
          recordHistory(p, room, {
            type: 'revisao_dividendo',
            title: `${card.id}: ${card.titulo}`,
            detail: hasPos
              ? `Provento unitário de ${card.ticker} atualizado para toda sua posição.`
              : `Provento unitário de ${card.ticker} atualizado no mercado compartilhado.`
          });
          checkAndMarkVictory(p, room);
        }
      }
    } else if (card.marketRule) {
      // FAT-10 / FAT-12 (Crise / Oportunidade com marketRule)
      const mr = card.marketRule;
      const pct = mr.percentages[0];
      const targetTickers = resolveTickersForMarketRule(room, mr, { chosenTicker, chosenSector });
      const res = applyCardMarketImpact(room.market, {
        cardId: card.id,
        tickers: targetTickers,
        percent: pct,
        incomeImpact: mr.incomeImpact
      });
      eventPayload.type = 'market_offer';
      eventPayload.actionTarget = 'buy';
      eventPayload.assets = targetTickers;
      eventPayload.offerPrices = res.offerPrices;
      eventPayload.effects = res.effects;
      eventPayload.appliedPercent = pct;
      eventPayload.allowBuy = true;
      eventPayload.allowSell = true;
    }
  }

  // 3. CORINGA
  else if (card.category === 'coringa' && card.marketRule) {
    const mr = card.marketRule;
    const allowedPcts = mr.percentages || [0];
    const pct = (typeof chosenPercent === 'number' && allowedPcts.includes(chosenPercent))
      ? chosenPercent
      : allowedPcts[0];

    const targetTickers = resolveTickersForMarketRule(room, mr, { chosenTicker, chosenSector });
    const res = applyCardMarketImpact(room.market, {
      cardId: card.id,
      tickers: targetTickers,
      percent: pct,
      incomeImpact: mr.incomeImpact
    });

    eventPayload.type = 'market_offer';
    eventPayload.actionTarget = pct > 0 ? 'statement' : 'buy';
    eventPayload.assets = targetTickers;
    eventPayload.offerPrices = res.offerPrices;
    eventPayload.effects = res.effects;
    eventPayload.appliedPercent = pct;
    eventPayload.allowBuy = true;
    eventPayload.allowSell = true;

    for (const p of presentPlayers) {
      const affectedOwned = p.holdings.filter(h => targetTickers.includes(h.ticker));
      if (affectedOwned.length > 0) {
        recordHistory(p, room, {
          type: 'evento_mercado',
          title: `${card.id}: ${card.titulo} (${pct > 0 ? '+' : ''}${pct}%)`,
          detail: `Cotações e/ou proventos atualizados para ${affectedOwned.map(h => h.ticker).join(', ')}.`
        });
        checkAndMarkVictory(p, room);
      }
    }
  }

  // 4. MISCELÂNEA
  else if (card.category === 'miscelania') {
    const monthlyCostCentavos = parseBRLToCentavos(card.gastoMensal);
    eventPayload.type = 'personal_expense';
    eventPayload.actionTarget = 'expense';
    for (const p of presentPlayers) {
      p.miscExpenseCentavos += monthlyCostCentavos;
      eventPayload.decisions[p.playerId] = 'registrado';
      recordHistory(p, room, {
        type: 'miscelanea',
        title: `${card.id}: ${card.titulo}`,
        detail: `Despesa mensal recorrente acrescida em +${(monthlyCostCentavos / 100).toFixed(2)} BRL.`
      });
    }
  }

  // 5. BENS MATERIAIS (Obrigatório no CDB; pendência se saldo insuficiente)
  else if (card.category === 'bens') {
    const costCentavos = parseBRLToCentavos(card.custoTotal);
    const resaleCentavos = card.vendavel && card.valorRevenda ? parseBRLToCentavos(card.valorRevenda) : 0;
    eventPayload.type = 'mandatory_goods';
    eventPayload.actionTarget = 'goods';
    eventPayload.custoCentavos = costCentavos;
    eventPayload.vendavel = Boolean(card.vendavel);
    eventPayload.valorRevendaCentavos = resaleCentavos;

    for (const p of presentPlayers) {
      const goodId = `good-${card.id}-${p.playerId}-${Date.now()}`;
      if (p.cdbCentavos >= costCentavos) {
        p.cdbCentavos -= costCentavos;
        p.goods.push({
          id: goodId,
          cardId: card.id,
          nome: card.nome,
          custoCentavos: costCentavos,
          vendavel: Boolean(card.vendavel),
          valorRevendaCentavos: resaleCentavos,
          acquiredAt: Date.now(),
          sold: false
        });
        eventPayload.decisions[p.playerId] = 'pagou';
        recordHistory(p, room, {
          type: 'bem_material',
          title: `${card.id}: ${card.nome}`,
          detail: `Débito obrigatório de ${(costCentavos / 100).toFixed(2)} BRL no CDB. Redução de saldo e juros mensais de 0,8% do CDB.`,
          cdbDelta: -costCentavos
        });
      } else {
        // NÃO debita parcialmente e NÃO deixa CDB negativo
        p.pendingGoods.push({
          id: goodId,
          cardId: card.id,
          nome: card.nome,
          custoCentavos: costCentavos,
          vendavel: Boolean(card.vendavel),
          valorRevendaCentavos: resaleCentavos,
          createdAt: Date.now(),
          status: 'pending'
        });
        eventPayload.decisions[p.playerId] = 'pendente';
        recordHistory(p, room, {
          type: 'bem_pendente',
          title: `Pendência obrigatória: ${card.nome}`,
          detail: `Saldo insuficiente no CDB (${(p.cdbCentavos / 100).toFixed(2)} BRL) para cobrir ${(costCentavos / 100).toFixed(2)} BRL. Venda ativos ou transfira para o CDB para quitar.`
        });
      }
    }
  }

  // 6. Cartas especiais se liberadas diretamente
  else if (card.category === 'abono') {
    eventPayload.type = 'personal_income';
    eventPayload.actionTarget = 'cash';
    for (const p of presentPlayers) {
      p.caixaCentavos += p.abonoCentavos;
      eventPayload.decisions[p.playerId] = 'recebido';
      recordHistory(p, room, {
        type: 'abono',
        title: 'Abono da Profissão',
        detail: `Abono creditado no caixa: +${(p.abonoCentavos / 100).toFixed(2)} BRL.`,
        caixaDelta: p.abonoCentavos
      });
      checkAndMarkVictory(p, room);
    }
  } else if (card.category === 'ferias') {
    eventPayload.type = 'personal_income';
    eventPayload.actionTarget = 'cash';
    for (const p of presentPlayers) {
      p.caixaCentavos += p.feriasCentavos;
      eventPayload.decisions[p.playerId] = 'recebido';
      recordHistory(p, room, {
        type: 'ferias',
        title: 'Férias da Profissão',
        detail: `Férias creditadas no caixa: +${(p.feriasCentavos / 100).toFixed(2)} BRL.`,
        caixaDelta: p.feriasCentavos
      });
      checkAndMarkVictory(p, room);
    }
  } else if (card.category === 'pagamento') {
    const mMap = getMarketAssetsMap(room);
    eventPayload.type = 'personal_income';
    eventPayload.actionTarget = 'cash';
    for (const p of presentPlayers) {
      const cf = computePlayerSummary(p, mMap).monthlyCashFlowG;
      p.caixaCentavos += cf;
      eventPayload.decisions[p.playerId] = 'recebido';
      recordHistory(p, room, {
        type: 'pagamento',
        title: 'Dia de Pagamento',
        detail: `Fluxo de caixa mensal aplicado: ${(cf >= 0 ? '+' : '')}${(cf / 100).toFixed(2)} BRL.`,
        caixaDelta: cf
      });
      checkAndMarkVictory(p, room);
    }
  } else if (card.category === 'auditoria') {
    eventPayload.type = 'notice';
    eventPayload.actionTarget = 'statement';
    for (const p of presentPlayers) {
      eventPayload.decisions[p.playerId] = 'conferência liberada';
    }
  }

  room.activeCardEvent = eventPayload;
  return eventPayload;
}

export function resolveTickersForMarketRule(room, mr, { chosenTicker, chosenSector } = {}) {
  const allAssets = Object.values(room.market.assets);
  if (mr.scope === 'all') {
    return allAssets.map(a => a.ticker);
  }
  if (mr.scope === 'stocks') {
    return allAssets.filter(a => a.kind === 'acoes').map(a => a.ticker);
  }
  if (mr.scope === 'funds') {
    return allAssets.filter(a => a.kind === 'fiis').map(a => a.ticker);
  }
  if (mr.scope === 'sectors') {
    const set = new Set(mr.sectors || []);
    return allAssets.filter(a => set.has(a.sector)).map(a => a.ticker);
  }
  if (mr.scope === 'sector') {
    const sec = chosenSector || allAssets[0].sector;
    return allAssets.filter(a => a.sector === sec).map(a => a.ticker);
  }
  if (mr.scope === 'single') {
    const t = (chosenTicker && room.market.assets[chosenTicker]) ? chosenTicker : allAssets[0].ticker;
    return [t];
  }
  return [];
}

// Compra de ativo durante oferta aberta
export function executeBuyAsset(room, playerId, { ticker, quantity, sourceAccount, opId }) {
  if (room.status === 'ended') {
    throw new Error('O evento foi encerrado.');
  }
  if (opId && room.processedOpIds.includes(opId)) {
    return { duplicate: true };
  }

  const player = room.players[playerId];
  if (!player) throw new Error('Participante não encontrado.');

  const evt = room.activeCardEvent;
  if (!evt || evt.status !== 'open' || !evt.allowBuy) {
    throw new Error('Não há oferta de compra aberta no momento.');
  }
  if (!evt.assets.includes(ticker)) {
    throw new Error(`O ativo ${ticker} não faz parte da oferta atual.`);
  }

  const asset = room.market.assets[ticker];
  if (!asset) throw new Error('Ativo inválido.');

  // Preço fixado na oferta aberta
  const offerPriceCentavos = evt.offerPrices[ticker] ?? asset.price;
  const qty = Number(quantity);
  const check = previewBuy(player, asset, qty, sourceAccount, offerPriceCentavos);
  if (!check.canBuy) {
    throw new Error(check.blockReason);
  }

  // Debita conta escolhida
  if (sourceAccount === 'caixa') player.caixaCentavos -= check.totalCostCentavos;
  else if (sourceAccount === 'cdb') player.cdbCentavos -= check.totalCostCentavos;
  else if (sourceAccount === 'poupanca') player.poupancaCentavos -= check.totalCostCentavos;

  // Soma custo e quantidade e recalcula preço médio ponderado
  let holding = player.holdings.find(h => h.ticker === ticker);
  if (!holding) {
    holding = {
      ticker: asset.ticker,
      name: asset.name,
      kind: asset.kind,
      sector: asset.sector,
      quantity: 0,
      totalCostCentavos: 0,
      avgPriceCentavos: 0,
      divMicro: asset.divMicro
    };
    player.holdings.push(holding);
  }
  holding.quantity += qty;
  holding.totalCostCentavos += check.totalCostCentavos;
  holding.avgPriceCentavos = Math.round(holding.totalCostCentavos / holding.quantity);
  holding.divMicro = asset.divMicro;

  // Registra que o jogador já comprou nesta oferta (mantendo a oferta aberta para compras sucessivas até concluir)
  evt.decisions[playerId] = 'bought';
  if (!evt.eligibleIds.includes(playerId)) {
    evt.eligibleIds.push(playerId);
  }

  if (opId) room.processedOpIds.push(opId);

  recordHistory(player, room, {
    type: 'compra',
    title: `Compra: ${qty}x ${ticker}`,
    detail: `Cotação fixa da oferta: ${(offerPriceCentavos / 100).toFixed(2)} BRL | Custo: ${(check.totalCostCentavos / 100).toFixed(2)} BRL via ${sourceAccount.toUpperCase()} | Novo PM: ${(holding.avgPriceCentavos / 100).toFixed(2)} BRL.`,
    caixaDelta: sourceAccount === 'caixa' ? -check.totalCostCentavos : 0,
    cdbDelta: sourceAccount === 'cdb' ? -check.totalCostCentavos : 0,
    poupancaDelta: sourceAccount === 'poupanca' ? -check.totalCostCentavos : 0
  });

  const wonNow = checkAndMarkVictory(player, room);
  return { ok: true, wonNow };
}

// Passar oportunidade ou concluir compras
export function executePassOrFinishOffer(room, playerId, { mode = 'pass', opId } = {}) {
  if (room.status === 'ended') {
    throw new Error('O evento foi encerrado.');
  }
  if (opId && room.processedOpIds.includes(opId)) {
    return { duplicate: true };
  }

  const player = room.players[playerId];
  if (!player) throw new Error('Participante não encontrado.');

  const evt = room.activeCardEvent;
  if (!evt || evt.status !== 'open') {
    throw new Error('Não há oferta aberta para responder.');
  }

  if (!evt.eligibleIds.includes(playerId)) {
    evt.eligibleIds.push(playerId);
  }

  const prev = evt.decisions[playerId];
  if (prev === 'bought' || mode === 'finish') {
    evt.decisions[playerId] = 'done';
  } else {
    evt.decisions[playerId] = 'passed';
  }

  if (opId) room.processedOpIds.push(opId);
  return { ok: true, status: evt.decisions[playerId] };
}

// Venda de ativo a qualquer momento pela cotação corrente compartilhada
export function executeSellAsset(room, playerId, { ticker, quantity, expectedQuoteVersion, expectedPriceCentavos, opId }) {
  if (room.status === 'ended') {
    throw new Error('O evento foi encerrado.');
  }
  if (opId && room.processedOpIds.includes(opId)) {
    return { duplicate: true };
  }

  const player = room.players[playerId];
  if (!player) throw new Error('Participante não encontrado.');

  const asset = room.market.assets[ticker];
  if (!asset) throw new Error('Ativo inválido.');

  // Validação de cotação vigente para evitar venda com preço desatualizado
  if (typeof expectedQuoteVersion === 'number' && expectedQuoteVersion !== asset.quoteVersion) {
    const err = new Error(`A cotação de ${ticker} mudou para R$ ${(asset.price / 100).toFixed(2)}. Confirme a nova cotação antes de vender.`);
    err.code = 'QUOTE_CHANGED';
    err.latestPriceCentavos = asset.price;
    err.latestQuoteVersion = asset.quoteVersion;
    throw err;
  }
  if (typeof expectedPriceCentavos === 'number' && expectedPriceCentavos !== asset.price) {
    const err = new Error(`A cotação de ${ticker} mudou para R$ ${(asset.price / 100).toFixed(2)}. Confirme a nova cotação antes de vender.`);
    err.code = 'QUOTE_CHANGED';
    err.latestPriceCentavos = asset.price;
    err.latestQuoteVersion = asset.quoteVersion;
    throw err;
  }

  const qty = Number(quantity);
  const check = previewSell(player, asset, qty);
  if (!check.canSell) {
    throw new Error(check.blockReason);
  }

  const holdingIdx = player.holdings.findIndex(h => h.ticker === ticker);
  const holding = player.holdings[holdingIdx];

  if (qty === holding.quantity) {
    player.holdings.splice(holdingIdx, 1);
  } else {
    holding.quantity -= qty;
    holding.totalCostCentavos -= check.proportionalCostCentavos;
    holding.avgPriceCentavos = Math.round(holding.totalCostCentavos / holding.quantity);
  }

  player.accumulatedLossCentavos = check.carryLossAfter;
  player.caixaCentavos += check.netProceedsCentavos;

  if (opId) room.processedOpIds.push(opId);

  recordHistory(player, room, {
    type: 'venda',
    title: `Venda: ${qty}x ${ticker}`,
    detail: `Cotação: ${(check.currentPriceCentavos / 100).toFixed(2)} BRL | Bruto: ${(check.grossProceedsCentavos / 100).toFixed(2)} BRL | Lucro/Prej: ${(check.rawProfitOrLossCentavos / 100).toFixed(2)} BRL | Prej. compensado: ${(check.compensatedLossCentavos / 100).toFixed(2)} BRL | Imposto educativo (15%): ${(check.taxCentavos / 100).toFixed(2)} BRL | Líquido no caixa: +${(check.netProceedsCentavos / 100).toFixed(2)} BRL.`,
    caixaDelta: check.netProceedsCentavos
  });

  const wonNow = checkAndMarkVictory(player, room);
  return { ok: true, sale: check, wonNow };
}

// Transferência entre contas (Caixa, CDB, Poupança)
export function executeTransfer(room, playerId, { fromAccount, toAccount, amountCentavos, transferAllCaixa, opId }) {
  if (room.status === 'ended') {
    throw new Error('O evento foi encerrado.');
  }
  if (opId && room.processedOpIds.includes(opId)) {
    return { duplicate: true };
  }

  const player = room.players[playerId];
  if (!player) throw new Error('Participante não encontrado.');

  const validAccounts = ['caixa', 'cdb', 'poupanca'];
  if (!validAccounts.includes(fromAccount) || !validAccounts.includes(toAccount)) {
    throw new Error('Conta de origem ou destino inválida.');
  }
  if (fromAccount === toAccount) {
    throw new Error('A conta de destino deve ser diferente da conta de origem.');
  }

  const getBal = acc =>
    acc === 'caixa' ? player.caixaCentavos :
    acc === 'cdb' ? player.cdbCentavos : player.poupancaCentavos;

  const setBal = (acc, val) => {
    if (acc === 'caixa') player.caixaCentavos = val;
    else if (acc === 'cdb') player.cdbCentavos = val;
    else if (acc === 'poupanca') player.poupancaCentavos = val;
  };

  const sourceBal = getBal(fromAccount);
  const amount = transferAllCaixa && fromAccount === 'caixa'
    ? sourceBal
    : Math.round(Number(amountCentavos));

  if (!Number.isInteger(amount) || amount <= 0) {
    throw new Error('Informe um valor válido maior que zero para transferir.');
  }
  if (amount > sourceBal) {
    throw new Error(`Saldo insuficiente em ${fromAccount.toUpperCase()} (${(sourceBal / 100).toFixed(2)} BRL).`);
  }

  setBal(fromAccount, sourceBal - amount);
  setBal(toAccount, getBal(toAccount) + amount);

  if (opId) room.processedOpIds.push(opId);

  recordHistory(player, room, {
    type: 'transferencia',
    title: `Transferência: ${fromAccount.toUpperCase()} → ${toAccount.toUpperCase()}`,
    detail: `Valor transferido: ${(amount / 100).toFixed(2)} BRL (não cria patrimônio novo; altera rendimento mensal futuro).`,
    caixaDelta: fromAccount === 'caixa' ? -amount : (toAccount === 'caixa' ? amount : 0),
    cdbDelta: fromAccount === 'cdb' ? -amount : (toAccount === 'cdb' ? amount : 0),
    poupancaDelta: fromAccount === 'poupanca' ? -amount : (toAccount === 'poupanca' ? amount : 0)
  });

  // Se transferiu para o CDB, verifica quitação automática única de bem material pendente
  const settled = toAccount === 'cdb' ? settlePendingGoodsIfPossible(player, room) : [];
  const wonNow = checkAndMarkVictory(player, room);

  return { ok: true, transferredCentavos: amount, settledGoods: settled, wonNow };
}

// Revenda opcional de bem material adquirido ao banco (para levantar caixa)
export function executeResellGood(room, playerId, { goodId, opId }) {
  if (room.status === 'ended') {
    throw new Error('O evento foi encerrado.');
  }
  if (opId && room.processedOpIds.includes(opId)) {
    return { duplicate: true };
  }

  const player = room.players[playerId];
  if (!player) throw new Error('Participante não encontrado.');

  const good = (player.goods || []).find(g => g.id === goodId);
  if (!good) throw new Error('Bem material não encontrado.');
  if (!good.vendavel || good.valorRevendaCentavos <= 0) {
    throw new Error('Este bem não possui opção de revenda ao banco.');
  }
  if (good.sold) {
    throw new Error('Este bem já foi revendido.');
  }

  good.sold = true;
  good.soldAt = Date.now();
  player.caixaCentavos += good.valorRevendaCentavos;

  if (opId) room.processedOpIds.push(opId);

  recordHistory(player, room, {
    type: 'revenda_bem',
    title: `Revenda de bem: ${good.nome}`,
    detail: `Revenda ao banco creditada no caixa: +${(good.valorRevendaCentavos / 100).toFixed(2)} BRL.`,
    caixaDelta: good.valorRevendaCentavos
  });

  const wonNow = checkAndMarkVictory(player, room);
  return { ok: true, wonNow };
}

export function closeCurrentRoundOffer(room) {
  if (!room.activeCardEvent) {
    return { closed: false, undecidedCount: 0 };
  }
  const evt = room.activeCardEvent;
  const present = getPresentPlayers(room);
  const undecided = present.filter(p => !evt.decisions[p.playerId]);
  evt.status = 'closed';
  evt.closedAt = Date.now();
  return {
    closed: true,
    undecidedCount: undecided.length,
    undecidedNames: undecided.map(p => p.name)
  };
}
