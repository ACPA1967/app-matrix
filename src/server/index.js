import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import QRCode from 'qrcode';
import {
  PROFISSOES,
  CARTAS_CATALOGO,
  TABULEIRO_CASAS,
  REGRAS_ECONOMICAS,
  auditCatalog,
  getCardImageUrl
} from '../catalog/index.js';
import { computePlayerSummary, previewBuy, previewSell } from '../domain/finance.js';
import {
  rollDiceAndMove,
  drawNextCardForCategory,
  releaseCard,
  executeBuyAsset,
  executePassOrFinishOffer,
  executeSellAsset,
  executeTransfer,
  executeResellGood,
  closeCurrentRoundOffer,
  getPresentPlayers,
  hasAnyPendingDebt
} from '../domain/gameEngine.js';
import { MARKET_SCENARIOS, tickMarketQuotes } from '../market/tickerEngine.js';
import { GameStore } from '../persistence/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../../public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 1024 * 1024) {
        reject(new Error('Payload muito grande.'));
      }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new Error('JSON inválido na requisição.'));
      }
    });
    req.on('error', reject);
  });
}

// Sanitiza estado para o participante individual (nunca expõe carteiras ou tokens de outros jogadores nem presenterKey)
export function buildPlayerView(room, playerId) {
  const player = room.players[playerId];
  if (!player) return null;
  const mMap = new Map(Object.entries(room.market.assets));
  const summary = computePlayerSummary(player, mMap);

  const safePlayer = {
    playerId: player.playerId,
    seatNumber: player.seatNumber,
    name: player.name,
    profession: player.profession,
    presence: player.presence,
    caixaCentavos: player.caixaCentavos,
    cdbCentavos: player.cdbCentavos,
    poupancaCentavos: player.poupancaCentavos,
    expenses: player.expenses,
    dependentUnitCostCentavos: player.dependentUnitCostCentavos,
    dependentsCount: player.dependentsCount,
    miscExpenseCentavos: player.miscExpenseCentavos,
    accumulatedLossCentavos: player.accumulatedLossCentavos,
    goods: player.goods,
    pendingGoods: player.pendingGoods,
    victoryCelebrated: player.victoryCelebrated,
    history: player.history,
    summary
  };

  let safeEvent = null;
  if (room.activeCardEvent) {
    const evt = room.activeCardEvent;
    safeEvent = {
      id: evt.id,
      round: evt.round,
      cardId: evt.cardId,
      category: evt.category,
      tag: evt.tag,
      titulo: evt.titulo,
      narrativa: evt.narrativa,
      destaque: evt.destaque,
      observacao: evt.observacao,
      imageUrl: evt.imageUrl,
      status: evt.status,
      type: evt.type,
      actionTarget: evt.actionTarget,
      assets: evt.assets,
      offerPrices: evt.offerPrices,
      effects: evt.effects,
      appliedPercent: evt.appliedPercent,
      allowBuy: evt.allowBuy,
      allowSell: evt.allowSell,
      custoCentavos: evt.custoCentavos,
      vendavel: evt.vendavel,
      valorRevendaCentavos: evt.valorRevendaCentavos,
      myDecision: evt.decisions[playerId] || null
    };
  }

  return {
    room: {
      roomId: room.roomId,
      status: room.status,
      roundNumber: room.roundNumber,
      started: room.started,
      pawnPosition: room.pawnPosition,
      activeCategory: room.activeCategory,
      activeSquareName: room.activeSquareName,
      lastDice: room.lastDice,
      lastMoveInfo: room.lastMoveInfo,
      hasPendingDebt: hasAnyPendingDebt(room),
      presentCount: getPresentPlayers(room).length
    },
    market: room.market,
    activeCardEvent: safeEvent,
    player: safePlayer,
    economicRules: REGRAS_ECONOMICAS
  };
}

// Visão completa para o apresentador e tela de projeção
export function buildPresenterView(room) {
  const mMap = new Map(Object.entries(room.market.assets));
  const playersList = room.seatOrder.map(id => {
    const p = room.players[id];
    const sum = computePlayerSummary(p, mMap);
    const pendingDebtCentavos = (p.pendingGoods || [])
      .filter(g => g.status === 'pending')
      .reduce((acc, g) => acc + g.custoCentavos, 0);
    return {
      playerId: p.playerId,
      seatNumber: p.seatNumber,
      name: p.name,
      profession: p.profession,
      presence: p.presence,
      caixaCentavos: p.caixaCentavos,
      cdbCentavos: p.cdbCentavos,
      poupancaCentavos: p.poupancaCentavos,
      passiveIncomeD: sum.passiveIncomeD,
      totalExpensesF: sum.totalExpensesF,
      monthlyCashFlowG: sum.monthlyCashFlowG,
      totalInvestedCentavos: sum.totalInvestedCentavos,
      holdingsCount: sum.holdings.length,
      pendingDebtCentavos,
      isWinner: sum.isWinner,
      offerDecision: room.activeCardEvent ? (room.activeCardEvent.decisions[p.playerId] || 'aguardando') : null
    };
  });

  const presentPlayers = playersList.filter(p => p.presence === 'present');
  const undecidedCount = room.activeCardEvent && room.activeCardEvent.status === 'open'
    ? presentPlayers.filter(p => !room.activeCardEvent.decisions[p.playerId]).length
    : 0;

  return {
    room: {
      roomId: room.roomId,
      inviteCode: room.inviteCode,
      maxPlayers: room.maxPlayers,
      status: room.status,
      roundNumber: room.roundNumber,
      started: room.started,
      pawnPosition: room.pawnPosition,
      activeCategory: room.activeCategory,
      activeSquareName: room.activeSquareName,
      lastDice: room.lastDice,
      lastMoveInfo: room.lastMoveInfo,
      hasPendingDebt: hasAnyPendingDebt(room),
      presentCount: presentPlayers.length,
      totalJoinedCount: playersList.length,
      undecidedCount
    },
    market: room.market,
    activeCardEvent: room.activeCardEvent,
    players: playersList,
    boardSquares: TABULEIRO_CASAS,
    economicRules: REGRAS_ECONOMICAS
  };
}

export function createAppServer({ dbPath, enableMarketTimer = true, marketTickMs = 3500 } = {}) {
  const audit = auditCatalog();
  if (!audit.ok) {
    console.warn('Avisos na auditoria do catálogo:', audit.errors);
  }

  const store = new GameStore({ dbPath });
  const wsClients = new Set(); // { ws, role: 'presenter'|'player', roomId, playerId }

  function broadcastRoomState(room) {
    for (const client of wsClients) {
      if (client.readyState !== 1) continue;
      const meta = client._matrixMeta;
      if (!meta || meta.roomId !== room.roomId) continue;

      if (meta.role === 'presenter') {
        client.send(JSON.stringify({
          type: 'state_update',
          payload: buildPresenterView(room)
        }));
      } else if (meta.role === 'player' && meta.playerId) {
        if (room.status === 'ended') {
          client.send(JSON.stringify({
            type: 'event_ended',
            message: 'Este evento foi encerrado pelo apresentador.'
          }));
        } else {
          const view = buildPlayerView(room, meta.playerId);
          if (view) {
            client.send(JSON.stringify({
              type: 'state_update',
              payload: view
            }));
          }
        }
      }
    }
  }

  function authenticatePresenter(req, room) {
    const key = req.headers['x-presenter-key'] || new URL(req.url, 'http://localhost').searchParams.get('presenterKey');
    if (!key || key !== room.presenterKey) {
      const err = new Error('Acesso não autorizado ao painel do apresentador.');
      err.statusCode = 401;
      throw err;
    }
  }

  function authenticatePlayer(req, room) {
    const token = req.headers['x-player-token'] || new URL(req.url, 'http://localhost').searchParams.get('token');
    if (!token) {
      const err = new Error('Token de participante ausente.');
      err.statusCode = 401;
      throw err;
    }
    const player = Object.values(room.players).find(p => p.token === token);
    if (!player) {
      const err = new Error('Sessão de participante inválida ou não pertence a esta sala.');
      err.statusCode = 403;
      throw err;
    }
    if (room.status === 'ended') {
      const err = new Error('Este evento já foi encerrado pelo apresentador. Consultas e operações bloqueadas.');
      err.statusCode = 403;
      throw err;
    }
    return player;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = urlObj.pathname;

      // Health & Catalog metadata
      if (req.method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, audit });
      }

      if (req.method === 'GET' && pathname === '/api/catalog') {
        const cardsWithImg = CARTAS_CATALOGO.map(c => ({ ...c, imageUrl: getCardImageUrl(c) }));
        return sendJson(res, 200, {
          profissoes: PROFISSOES,
          boardSquares: TABULEIRO_CASAS,
          cards: cardsWithImg,
          scenarios: MARKET_SCENARIOS,
          economicRules: REGRAS_ECONOMICAS
        });
      }

      // Criar sala (1 a 50 vagas)
      if (req.method === 'POST' && pathname === '/api/rooms') {
        const body = await readBody(req);
        const room = store.createRoom({ maxPlayers: body.maxPlayers });
        return sendJson(res, 201, {
          roomId: room.roomId,
          presenterKey: room.presenterKey,
          inviteCode: room.inviteCode,
          maxPlayers: room.maxPlayers,
          state: buildPresenterView(room)
        });
      }

      // Informações públicas mínimas do convite (sem expor chaves ou carteiras)
      if (req.method === 'GET' && pathname.startsWith('/api/invite/')) {
        const code = decodeURIComponent(pathname.slice('/api/invite/'.length));
        const room = store.getRoomByInviteCode(code);
        if (!room) return sendJson(res, 404, { error: 'Convite inválido ou sala não encontrada.' });
        if (room.status === 'ended') {
          return sendJson(res, 403, { error: 'Este evento já foi encerrado pelo apresentador.', status: 'ended' });
        }
        return sendJson(res, 200, {
          roomId: room.roomId,
          inviteCode: room.inviteCode,
          status: room.status,
          maxPlayers: room.maxPlayers,
          joinedCount: room.seatOrder.length,
          availableSeats: Math.max(0, room.maxPlayers - room.seatOrder.length)
        });
      }

      // QR Code SVG/DataURL para o link único de convite (sem credenciais)
      if (req.method === 'GET' && pathname === '/api/qrcode') {
        const inviteCode = urlObj.searchParams.get('inviteCode');
        const room = store.getRoomByInviteCode(inviteCode);
        if (!room) return sendJson(res, 404, { error: 'Sala não encontrada.' });
        const origin = `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host || 'localhost:3000'}`;
        const joinUrl = `${origin}/?invite=${encodeURIComponent(room.inviteCode)}`;
        const qrDataUrl = await QRCode.toDataURL(joinUrl, {
          width: 420,
          margin: 2,
          color: { dark: '#041524', light: '#ffffff' }
        });
        return sendJson(res, 200, { joinUrl, qrDataUrl });
      }

      // Entrada atômica ou reconexão de participante
      if (req.method === 'POST' && pathname === '/api/join') {
        const body = await readBody(req);
        const result = await store.joinOrReconnectByInvite(body.inviteCode, {
          name: body.name,
          playerToken: body.playerToken,
          clientNonce: body.clientNonce
        });
        broadcastRoomState(result.room);
        return sendJson(res, 200, {
          reconnected: result.reconnected,
          playerId: result.player.playerId,
          playerToken: result.player.token,
          roomId: result.room.roomId,
          state: buildPlayerView(result.room, result.player.playerId)
        });
      }

      // Rotas de sala: /api/rooms/:roomId/...
      const roomMatch = pathname.match(/^\/api\/rooms\/([^/]+)(?:\/(.*))?$/);
      if (roomMatch) {
        const roomId = decodeURIComponent(roomMatch[1]);
        const subRoute = roomMatch[2] || '';
        const room = store.getRoom(roomId);
        if (!room) return sendJson(res, 404, { error: 'Sala não encontrada.' });

        // --- Rotas do Apresentador ---
        if (subRoute === 'presenter-state' && req.method === 'GET') {
          authenticatePresenter(req, room);
          return sendJson(res, 200, buildPresenterView(room));
        }

        if (subRoute === 'status' && req.method === 'POST') {
          authenticatePresenter(req, room);
          const body = await readBody(req);
          await store.withRoomLock(roomId, (r) => {
            if (!['open', 'closed_entries', 'ended'].includes(body.status)) {
              throw new Error('Status inválido.');
            }
            if (r.status === 'ended' && body.status !== 'ended') {
              throw new Error('Evento já encerrado não pode ser reaberto.');
            }
            r.status = body.status;
          });
          broadcastRoomState(room);
          return sendJson(res, 200, buildPresenterView(room));
        }

        if (subRoute === 'roll' && req.method === 'POST') {
          authenticatePresenter(req, room);
          const body = await readBody(req);
          const moveInfo = await store.withRoomLock(roomId, (r) => {
            store.saveUndoSnapshot(r);
            return rollDiceAndMove(r, {
              dice: body.dice,
              targetPosition: body.targetPosition
            });
          });
          broadcastRoomState(room);
          return sendJson(res, 200, { moveInfo, state: buildPresenterView(room) });
        }

        if (subRoute === 'draw-card' && req.method === 'POST') {
          authenticatePresenter(req, room);
          const body = await readBody(req);
          const card = drawNextCardForCategory(room, body.category);
          return sendJson(res, 200, {
            card: { ...card, imageUrl: getCardImageUrl(card) }
          });
        }

        if (subRoute === 'release-card' && req.method === 'POST') {
          authenticatePresenter(req, room);
          const body = await readBody(req);
          const evt = await store.withRoomLock(roomId, (r) => {
            store.saveUndoSnapshot(r);
            return releaseCard(r, {
              cardId: body.cardId,
              chosenPercent: body.chosenPercent,
              chosenTicker: body.chosenTicker,
              chosenSector: body.chosenSector
            });
          });
          broadcastRoomState(room);
          return sendJson(res, 200, { event: evt, state: buildPresenterView(room) });
        }

        if (subRoute === 'close-round' && req.method === 'POST') {
          authenticatePresenter(req, room);
          const info = await store.withRoomLock(roomId, (r) => closeCurrentRoundOffer(r));
          broadcastRoomState(room);
          return sendJson(res, 200, { ...info, state: buildPresenterView(room) });
        }

        if (subRoute === 'market-scenario' && req.method === 'POST') {
          authenticatePresenter(req, room);
          const body = await readBody(req);
          await store.withRoomLock(roomId, (r) => {
            if (!MARKET_SCENARIOS[body.scenario]) {
              throw new Error('Cenário de mercado inválido.');
            }
            r.market.scenario = body.scenario;
            if (body.tickNow) {
              tickMarketQuotes(r.market);
            }
          });
          broadcastRoomState(room);
          return sendJson(res, 200, buildPresenterView(room));
        }

        if (subRoute === 'player-presence' && req.method === 'POST') {
          authenticatePresenter(req, room);
          const body = await readBody(req);
          await store.withRoomLock(roomId, (r) => {
            const p = r.players[body.playerId];
            if (!p) throw new Error('Jogador não encontrado.');
            p.presence = body.presence === 'away' ? 'away' : 'present';
          });
          broadcastRoomState(room);
          return sendJson(res, 200, buildPresenterView(room));
        }

        if (subRoute === 'undo' && req.method === 'POST') {
          authenticatePresenter(req, room);
          const restored = await store.undoLastRoomChange(roomId);
          broadcastRoomState(restored);
          return sendJson(res, 200, buildPresenterView(restored));
        }

        // --- Rotas do Participante Individual ---
        if (subRoute === 'me' && req.method === 'GET') {
          const player = authenticatePlayer(req, room);
          return sendJson(res, 200, buildPlayerView(room, player.playerId));
        }

        if (subRoute === 'preview-buy' && req.method === 'POST') {
          const player = authenticatePlayer(req, room);
          const body = await readBody(req);
          const asset = room.market.assets[body.ticker];
          if (!asset) return sendJson(res, 404, { error: 'Ativo não encontrado.' });
          const offerPrice = room.activeCardEvent?.offerPrices?.[body.ticker] ?? asset.price;
          return sendJson(res, 200, previewBuy(player, asset, Number(body.quantity), body.sourceAccount, offerPrice));
        }

        if (subRoute === 'buy' && req.method === 'POST') {
          const player = authenticatePlayer(req, room);
          const body = await readBody(req);
          const result = await store.withRoomLock(roomId, (r) =>
            executeBuyAsset(r, player.playerId, {
              ticker: body.ticker,
              quantity: body.quantity,
              sourceAccount: body.sourceAccount,
              opId: body.opId
            })
          );
          broadcastRoomState(room);
          return sendJson(res, 200, { ...result, state: buildPlayerView(room, player.playerId) });
        }

        if (subRoute === 'pass' && req.method === 'POST') {
          const player = authenticatePlayer(req, room);
          const body = await readBody(req);
          const result = await store.withRoomLock(roomId, (r) =>
            executePassOrFinishOffer(r, player.playerId, {
              mode: body.mode || 'pass',
              opId: body.opId
            })
          );
          broadcastRoomState(room);
          return sendJson(res, 200, { ...result, state: buildPlayerView(room, player.playerId) });
        }

        if (subRoute === 'preview-sell' && req.method === 'POST') {
          const player = authenticatePlayer(req, room);
          const body = await readBody(req);
          const asset = room.market.assets[body.ticker];
          if (!asset) return sendJson(res, 404, { error: 'Ativo não encontrado.' });
          return sendJson(res, 200, previewSell(player, asset, Number(body.quantity)));
        }

        if (subRoute === 'sell' && req.method === 'POST') {
          const player = authenticatePlayer(req, room);
          const body = await readBody(req);
          const result = await store.withRoomLock(roomId, (r) =>
            executeSellAsset(r, player.playerId, {
              ticker: body.ticker,
              quantity: body.quantity,
              expectedQuoteVersion: body.expectedQuoteVersion,
              expectedPriceCentavos: body.expectedPriceCentavos,
              opId: body.opId
            })
          );
          broadcastRoomState(room);
          return sendJson(res, 200, { ...result, state: buildPlayerView(room, player.playerId) });
        }

        if (subRoute === 'transfer' && req.method === 'POST') {
          const player = authenticatePlayer(req, room);
          const body = await readBody(req);
          const result = await store.withRoomLock(roomId, (r) =>
            executeTransfer(r, player.playerId, {
              fromAccount: body.fromAccount,
              toAccount: body.toAccount,
              amountCentavos: body.amountCentavos,
              transferAllCaixa: Boolean(body.transferAllCaixa),
              opId: body.opId
            })
          );
          broadcastRoomState(room);
          return sendJson(res, 200, { ...result, state: buildPlayerView(room, player.playerId) });
        }

        if (subRoute === 'resell-good' && req.method === 'POST') {
          const player = authenticatePlayer(req, room);
          const body = await readBody(req);
          const result = await store.withRoomLock(roomId, (r) =>
            executeResellGood(r, player.playerId, {
              goodId: body.goodId,
              opId: body.opId
            })
          );
          broadcastRoomState(room);
          return sendJson(res, 200, { ...result, state: buildPlayerView(room, player.playerId) });
        }
      }

      // Arquivos estáticos em public/
      let reqPath = pathname === '/' ? '/index.html' : pathname;
      const safeRel = path.normalize(reqPath).replace(/^(\.\.(\/|\|$))+/, '');
      const filePath = path.join(PUBLIC_DIR, safeRel);
      if (filePath.startsWith(PUBLIC_DIR) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        return fs.createReadStream(filePath).pipe(res);
      }

      return sendJson(res, 404, { error: 'Rota não encontrada.' });
    } catch (err) {
      const code = err.statusCode || 400;
      return sendJson(res, code, {
        error: err.message || 'Erro interno no servidor.',
        code: err.code || undefined,
        latestPriceCentavos: err.latestPriceCentavos,
        latestQuoteVersion: err.latestQuoteVersion
      });
    }
  });

  // WebSocket Server para sincronização em tempo real
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws) => {
    wsClients.add(ws);
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'subscribe') {
          const room = store.getRoom(msg.roomId);
          if (!room) {
            ws.send(JSON.stringify({ type: 'error', error: 'Sala não encontrada.' }));
            return;
          }
          if (msg.role === 'presenter' && msg.presenterKey === room.presenterKey) {
            ws._matrixMeta = { role: 'presenter', roomId: room.roomId };
            ws.send(JSON.stringify({ type: 'state_update', payload: buildPresenterView(room) }));
          } else if (msg.role === 'player' && msg.playerToken) {
            if (room.status === 'ended') {
              ws.send(JSON.stringify({ type: 'event_ended', message: 'Este evento já foi encerrado pelo apresentador.' }));
              return;
            }
            const p = Object.values(room.players).find(pl => pl.token === msg.playerToken);
            if (p) {
              ws._matrixMeta = { role: 'player', roomId: room.roomId, playerId: p.playerId };
              ws.send(JSON.stringify({ type: 'state_update', payload: buildPlayerView(room, p.playerId) }));
            }
          }
        }
      } catch {
        // ignore malformed ws frames
      }
    });
    ws.on('close', () => {
      wsClients.delete(ws);
    });
  });

  // Timer de atualização de cotações (±5% da âncora mais recente)
  let tickerInterval = null;
  if (enableMarketTimer) {
    tickerInterval = setInterval(() => {
      for (const room of store.rooms.values()) {
        if (room.status === 'ended') continue;
        const changed = tickMarketQuotes(room.market);
        if (changed.length > 0) {
          broadcastRoomState(room);
        }
      }
    }, marketTickMs);
  }

  function shutdown() {
    if (tickerInterval) clearInterval(tickerInterval);
    for (const c of wsClients) {
      try { c.close(); } catch {}
    }
    wss.close();
    store.close();
  }

  return { server, wss, store, shutdown, broadcastRoomState };
}

// Execução direta via CLI
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';
  const dbPath = process.env.DB_PATH || path.join(process.cwd(), 'data', 'matrix.db');
  const { server } = createAppServer({ dbPath });
  server.listen(port, host, () => {
    console.log(`Matrix Financeira Dividendos rodando em http://${host}:${port}`);
  });
}
