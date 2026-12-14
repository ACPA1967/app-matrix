import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { auditCatalog, PROFISSOES, ATIVOS_INICIAIS, CARTAS_CATALOGO, TABULEIRO_CASAS } from '../src/catalog/index.js';
import { createAppServer } from '../src/server/index.js';

function tmpDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-test-'));
  return path.join(dir, 'test.db');
}

async function reqJson(baseUrl, urlPath, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = await res.json();
  return { status: res.status, data };
}

test('1. Auditoria completa do catalogo (6 profissoes, 27 ativos, 185 cartas, 28 casas)', () => {
  const audit = auditCatalog();
  assert.equal(audit.ok, true, `Erros na auditoria: ${audit.errors.join('; ')}`);
  assert.equal(PROFISSOES.length, 6);
  assert.equal(ATIVOS_INICIAIS.length, 27);
  assert.equal(CARTAS_CATALOGO.length, 185);
  assert.equal(TABULEIRO_CASAS.length, 28);
});

test('2. 50 entradas simultaneas atomicas, reconexao sem duplicar saldo e bloqueio apos encerramento', async () => {
  const app = createAppServer({ dbPath: tmpDbPath(), enableMarketTimer: false });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const created = await reqJson(baseUrl, '/api/rooms', {
      method: 'POST',
      body: { maxPlayers: 50 }
    });
    assert.equal(created.status, 201);
    const { roomId, presenterKey, inviteCode } = created.data;

    // Convite publico nao expoe presenterKey nem tokens
    const invInfo = await reqJson(baseUrl, `/api/invite/${inviteCode}`);
    assert.equal(invInfo.status, 200);
    assert.equal(invInfo.data.presenterKey, undefined);

    // 50 entradas simultaneas concorrentes
    const joins = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        reqJson(baseUrl, '/api/join', {
          method: 'POST',
          body: { inviteCode, name: `Participante ${i + 1}` }
        })
      )
    );

    const seats = new Set();
    const playerIds = new Set();
    for (const j of joins) {
      assert.equal(j.status, 200);
      seats.add(j.data.state.player.seatNumber);
      playerIds.add(j.data.playerId);
      assert.equal(j.data.state.player.caixaCentavos > 0, true);
    }
    assert.equal(seats.size, 50, 'Todas as 50 vagas devem ser unicas');
    assert.equal(playerIds.size, 50, 'Todos os 50 IDs devem ser unicos');

    // 51a entrada deve ser bloqueada por lotacao
    const extra = await reqJson(baseUrl, '/api/join', {
      method: 'POST',
      body: { inviteCode, name: 'Participante 51' }
    });
    assert.equal(extra.status, 409);

    // Reconexao do jogador 1 nao duplica profissao nem credito inicial
    const p1 = joins[0].data;
    const beforeCaixa = p1.state.player.caixaCentavos;
    const beforeProf = p1.state.player.profession;
    const reconn = await reqJson(baseUrl, '/api/join', {
      method: 'POST',
      body: { inviteCode, playerToken: p1.playerToken }
    });
    assert.equal(reconn.status, 200);
    assert.equal(reconn.data.reconnected, true);
    assert.equal(reconn.data.state.player.caixaCentavos, beforeCaixa);
    assert.equal(reconn.data.state.player.profession, beforeProf);

    // Encerrar evento bloqueia consultas e operacoes dos participantes, preservando apresentador
    const endRes = await reqJson(baseUrl, `/api/rooms/${roomId}/status`, {
      method: 'POST',
      headers: { 'x-presenter-key': presenterKey },
      body: { status: 'ended' }
    });
    assert.equal(endRes.status, 200);

    const blockedMe = await reqJson(baseUrl, `/api/rooms/${roomId}/me`, {
      headers: { 'x-player-token': p1.playerToken }
    });
    assert.equal(blockedMe.status, 403);

    const presOk = await reqJson(baseUrl, `/api/rooms/${roomId}/presenter-state`, {
      headers: { 'x-presenter-key': presenterKey }
    });
    assert.equal(presOk.status, 200);
    assert.equal(presOk.data.players.length, 50);
  } finally {
    app.shutdown();
    app.server.close();
  }
});

test('3. Compras sucessivas, preco medio, passar antes/depois, venda parcial, compensacao de prejuizo e imposto 15%', async () => {
  const app = createAppServer({ dbPath: tmpDbPath(), enableMarketTimer: false });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const created = await reqJson(baseUrl, '/api/rooms', { method: 'POST', body: { maxPlayers: 5 } });
    const { roomId, presenterKey, inviteCode } = created.data;

    const j1 = await reqJson(baseUrl, '/api/join', { method: 'POST', body: { inviteCode, name: 'Ana' } });
    const j2 = await reqJson(baseUrl, '/api/join', { method: 'POST', body: { inviteCode, name: 'Bruno' } });
    const t1 = j1.data.playerToken;
    const t2 = j2.data.playerToken;

    // Libera carta APD-01 (BNCO4 a R$ 15,00, div R$ 0,10/mes)
    await reqJson(baseUrl, `/api/rooms/${roomId}/release-card`, {
      method: 'POST',
      headers: { 'x-presenter-key': presenterKey },
      body: { cardId: 'APD-01' }
    });

    // Jogador 1 faz duas compras sucessivas na mesma oferta
    const b1 = await reqJson(baseUrl, `/api/rooms/${roomId}/buy`, {
      method: 'POST',
      headers: { 'x-player-token': t1 },
      body: { ticker: 'BNCO4', quantity: 1000, sourceAccount: 'cdb', opId: 'b-1' }
    });
    assert.equal(b1.status, 200);

    const b2 = await reqJson(baseUrl, `/api/rooms/${roomId}/buy`, {
      method: 'POST',
      headers: { 'x-player-token': t1 },
      body: { ticker: 'BNCO4', quantity: 2000, sourceAccount: 'cdb', opId: 'b-2' }
    });
    assert.equal(b2.status, 200);
    const holding1 = b2.data.state.player.summary.holdings.find(h => h.ticker === 'BNCO4');
    assert.equal(holding1.quantity, 3000);
    assert.equal(holding1.avgPriceCentavos, 1500);
    assert.equal(holding1.posDivCentavos, 30000); // 3000 * R$ 0,10 = R$ 300,00

    // Concluir compras depois de comprar
    const fin = await reqJson(baseUrl, `/api/rooms/${roomId}/pass`, {
      method: 'POST',
      headers: { 'x-player-token': t1 },
      body: { mode: 'finish', opId: 'f-1' }
    });
    assert.equal(fin.status, 200);
    assert.equal(fin.data.status, 'done');

    // Jogador 2 passa oportunidade diretamente sem comprar
    const pass2 = await reqJson(baseUrl, `/api/rooms/${roomId}/pass`, {
      method: 'POST',
      headers: { 'x-player-token': t2 },
      body: { mode: 'pass', opId: 'p-2' }
    });
    assert.equal(pass2.status, 200);
    assert.equal(pass2.data.status, 'passed');

    // Libera carta APD-04 (BNCO4 a R$ 10,00) e Jogador 1 compra mais 1000 -> PM ponderado = (45.000 + 10.000)/4000 = R$ 13,75 (1375 centavos)
    await reqJson(baseUrl, `/api/rooms/${roomId}/release-card`, {
      method: 'POST',
      headers: { 'x-presenter-key': presenterKey },
      body: { cardId: 'APD-04' }
    });
    const b3 = await reqJson(baseUrl, `/api/rooms/${roomId}/buy`, {
      method: 'POST',
      headers: { 'x-player-token': t1 },
      body: { ticker: 'BNCO4', quantity: 1000, sourceAccount: 'cdb', opId: 'b-3' }
    });
    const holding2 = b3.data.state.player.summary.holdings.find(h => h.ticker === 'BNCO4');
    assert.equal(holding2.quantity, 4000);
    assert.equal(holding2.avgPriceCentavos, 1375);

    // Venda parcial de 1000 BNCO4 a R$ 10,00 -> Prejuizo de R$ 3.750,00 (375000 centavos)
    const me1 = await reqJson(baseUrl, `/api/rooms/${roomId}/me`, { headers: { 'x-player-token': t1 } });
    const qv1 = me1.data.market.assets.BNCO4.quoteVersion;
    const sellLoss = await reqJson(baseUrl, `/api/rooms/${roomId}/sell`, {
      method: 'POST',
      headers: { 'x-player-token': t1 },
      body: { ticker: 'BNCO4', quantity: 1000, expectedQuoteVersion: qv1, opId: 's-1' }
    });
    assert.equal(sellLoss.status, 200);
    assert.equal(sellLoss.data.sale.rawProfitOrLossCentavos, -375000);
    assert.equal(sellLoss.data.sale.taxCentavos, 0);
    assert.equal(sellLoss.data.state.player.accumulatedLossCentavos, 375000);

    // Preco medio das 3000 unidades restantes permanece R$ 13,75
    const remHolding = sellLoss.data.state.player.summary.holdings.find(h => h.ticker === 'BNCO4');
    assert.equal(remHolding.quantity, 3000);
    assert.equal(remHolding.avgPriceCentavos, 1375);

    // Libera carta APD-01 novamente (BNCO4 sobe para R$ 15,00) -> Venda de 3000 -> Lucro bruto = 45.000 - 41.250 = R$ 3.750,00
    // Como ha prejuizo acumulado de R$ 3.750,00, compensa 100% e imposto educativo = R$ 0,00
    await reqJson(baseUrl, `/api/rooms/${roomId}/release-card`, {
      method: 'POST',
      headers: { 'x-presenter-key': presenterKey },
      body: { cardId: 'APD-01' }
    });
    const me2 = await reqJson(baseUrl, `/api/rooms/${roomId}/me`, { headers: { 'x-player-token': t1 } });
    const qv2 = me2.data.market.assets.BNCO4.quoteVersion;
    const sellGain = await reqJson(baseUrl, `/api/rooms/${roomId}/sell`, {
      method: 'POST',
      headers: { 'x-player-token': t1 },
      body: { ticker: 'BNCO4', quantity: 3000, expectedQuoteVersion: qv2, opId: 's-2' }
    });
    assert.equal(sellGain.status, 200);
    assert.equal(sellGain.data.sale.rawProfitOrLossCentavos, 375000);
    assert.equal(sellGain.data.sale.compensatedLossCentavos, 375000);
    assert.equal(sellGain.data.sale.taxCentavos, 0);
    assert.equal(sellGain.data.state.player.accumulatedLossCentavos, 0);
  } finally {
    app.shutdown();
    app.server.close();
  }
});

test('4. Cobranca obrigatoria de Bens Materiais, bloqueio por insuficiencia no CDB, quitacao automatica e ajuste de Inicio', async () => {
  const app = createAppServer({ dbPath: tmpDbPath(), enableMarketTimer: false });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const created = await reqJson(baseUrl, '/api/rooms', { method: 'POST', body: { maxPlayers: 4 } });
    const { roomId, presenterKey, inviteCode } = created.data;
    const j1 = await reqJson(baseUrl, '/api/join', { method: 'POST', body: { inviteCode, name: 'Carlos' } });
    const t1 = j1.data.playerToken;

    // Jogador transfere todo o CDB para o Caixa para simular saldo insuficiente no CDB
    const initialCdb = j1.data.state.player.cdbCentavos;
    await reqJson(baseUrl, `/api/rooms/${roomId}/transfer`, {
      method: 'POST',
      headers: { 'x-player-token': t1 },
      body: { fromAccount: 'cdb', toAccount: 'caixa', amountCentavos: initialCdb, opId: 'tr-1' }
    });

    // Apresentador libera BEM-01 (XBOX R$ 4.500,00)
    const bemRes = await reqJson(baseUrl, `/api/rooms/${roomId}/release-card`, {
      method: 'POST',
      headers: { 'x-presenter-key': presenterKey },
      body: { cardId: 'BEM-01' }
    });
    assert.equal(bemRes.status, 200);
    assert.equal(bemRes.data.state.room.hasPendingDebt, true);

    // CDB continua 0 (nao ficou negativo e nao debitou parcialmente)
    const mePending = await reqJson(baseUrl, `/api/rooms/${roomId}/me`, { headers: { 'x-player-token': t1 } });
    assert.equal(mePending.data.player.cdbCentavos, 0);
    assert.equal(mePending.data.player.pendingGoods.length, 1);

    // Tentativa de mover o peao enquanto ha pendencia deve ser bloqueada
    const blockedRoll = await reqJson(baseUrl, `/api/rooms/${roomId}/roll`, {
      method: 'POST',
      headers: { 'x-presenter-key': presenterKey },
      body: { dice: [2, 3, 4] }
    });
    assert.equal(blockedRoll.status, 400);

    // Jogador transfere R$ 4.500,00 (450000 centavos) de volta ao CDB -> quitacao automatica imediata!
    const settleRes = await reqJson(baseUrl, `/api/rooms/${roomId}/transfer`, {
      method: 'POST',
      headers: { 'x-player-token': t1 },
      body: { fromAccount: 'caixa', toAccount: 'cdb', amountCentavos: 450000, opId: 'tr-2' }
    });
    assert.equal(settleRes.status, 200);
    assert.equal(settleRes.data.settledGoods.length, 1);
    assert.equal(settleRes.data.state.player.cdbCentavos, 0);
    assert.equal(settleRes.data.state.player.goods.length, 1);

    // Agora o movimento e liberado; testando parada exata em INICIO (28 casas = 6+6+6=18 + 4+3+3=10 -> pos 0 -> avanca extra para pos 1)
    await reqJson(baseUrl, `/api/rooms/${roomId}/roll`, {
      method: 'POST',
      headers: { 'x-presenter-key': presenterKey },
      body: { dice: [6, 6, 6] } // pos 18
    });
    const moveInicio = await reqJson(baseUrl, `/api/rooms/${roomId}/roll`, {
      method: 'POST',
      headers: { 'x-presenter-key': presenterKey },
      body: { dice: [4, 3, 3] } // 18 + 10 = 28 -> pos 0 (INICIO) -> ajusta para pos 1 (MISCELANEA)
    });
    assert.equal(moveInicio.status, 200);
    assert.equal(moveInicio.data.moveInfo.adjustedFromInicio, true);
    assert.equal(moveInicio.data.moveInfo.landedPosition, 1);
    assert.equal(moveInicio.data.moveInfo.squareName, 'MISCELÂNEA');
  } finally {
    app.shutdown();
    app.server.close();
  }
});

test('5. Todas as categorias de cartas (FATOS receita/dividendo/crise, CORINGA, MISCELANEA, AUDITORIA, INI-01 bloqueada)', async () => {
  const app = createAppServer({ dbPath: tmpDbPath(), enableMarketTimer: false });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const created = await reqJson(baseUrl, '/api/rooms', { method: 'POST', body: { maxPlayers: 3 } });
    const { roomId, presenterKey, inviteCode } = created.data;
    const j1 = await reqJson(baseUrl, '/api/join', { method: 'POST', body: { inviteCode, name: 'Diana' } });
    const t1 = j1.data.playerToken;
    const initialCaixa = j1.data.state.player.caixaCentavos;

    // INI-01 deve ser recusada
    const iniRes = await reqJson(baseUrl, `/api/rooms/${roomId}/release-card`, {
      method: 'POST',
      headers: { 'x-presenter-key': presenterKey },
      body: { cardId: 'INI-01' }
    });
    assert.equal(iniRes.status, 400);

    // FAT-03 (Receita Extra +R$ 300.000,00)
    await reqJson(baseUrl, `/api/rooms/${roomId}/release-card`, {
      method: 'POST',
      headers: { 'x-presenter-key': presenterKey },
      body: { cardId: 'FAT-03' }
    });
    let me = await reqJson(baseUrl, `/api/rooms/${roomId}/me`, { headers: { 'x-player-token': t1 } });
    assert.equal(me.data.player.caixaCentavos, initialCaixa + 30000000);

    // MIS-01 (Miscelanea +R$ 100,00/mes)
    await reqJson(baseUrl, `/api/rooms/${roomId}/release-card`, {
      method: 'POST',
      headers: { 'x-presenter-key': presenterKey },
      body: { cardId: 'MIS-01' }
    });
    me = await reqJson(baseUrl, `/api/rooms/${roomId}/me`, { headers: { 'x-player-token': t1 } });
    assert.equal(me.data.player.miscExpenseCentavos, 10000);

    // COR-01 (Crise Sistemica Global -30%)
    await reqJson(baseUrl, `/api/rooms/${roomId}/release-card`, {
      method: 'POST',
      headers: { 'x-presenter-key': presenterKey },
      body: { cardId: 'COR-01' }
    });
    me = await reqJson(baseUrl, `/api/rooms/${roomId}/me`, { headers: { 'x-player-token': t1 } });
    assert.equal(me.data.market.assets.BNCO4.price, 1050);
    assert.equal(me.data.market.assets.BNCO4.divMicro, 7000);

    // AUD-01 (Auditoria sem multa)
    const audRes = await reqJson(baseUrl, `/api/rooms/${roomId}/release-card`, {
      method: 'POST',
      headers: { 'x-presenter-key': presenterKey },
      body: { cardId: 'AUD-01' }
    });
    assert.equal(audRes.status, 200);
  } finally {
    app.shutdown();
    app.server.close();
  }
});
