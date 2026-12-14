// Matrix Financeira Dividendos — Frontend Client (ES Module)

const BRL_FMT = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const NUM_FMT = new Intl.NumberFormat('pt-BR');

function fmtBRL(centavos) {
  return BRL_FMT.format((Number(centavos) || 0) / 100);
}

function fmtDivUnit(divMicro) {
  const val = (Number(divMicro) || 0) / 100000;
  return 'R$ ' + val.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 5 });
}

function genOpId() {
  return 'op-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
}

const state = {
  role: null, // 'presenter' | 'player'
  roomId: null,
  presenterKey: null,
  playerId: null,
  playerToken: null,
  ws: null,
  wsReconnectTimer: null,
  presenterView: null,
  playerView: null,
  catalog: null,
  previewedCard: null,
  lastSeenEventId: null,
  tickerPaused: false,
  tickerSignature: ''
};

// --- HTTP Helper ---
async function api(url, { method = 'GET', body, headers = {} } = {}) {
  const h = { ...headers };
  if (state.presenterKey) h['x-presenter-key'] = state.presenterKey;
  if (state.playerToken) h['x-player-token'] = state.playerToken;
  if (body !== undefined) h['Content-Type'] = 'application/json';

  const res = await fetch(url, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Erro HTTP ${res.status}`);
    err.code = data.code;
    err.latestPriceCentavos = data.latestPriceCentavos;
    err.latestQuoteVersion = data.latestQuoteVersion;
    throw err;
  }
  return data;
}

// --- WebSocket Sync ---
function connectWebSocket() {
  if (state.ws) {
    try { state.ws.close(); } catch {}
  }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}`);
  state.ws = ws;

  ws.onopen = () => {
    if (state.role === 'presenter' && state.roomId && state.presenterKey) {
      ws.send(JSON.stringify({
        type: 'subscribe',
        role: 'presenter',
        roomId: state.roomId,
        presenterKey: state.presenterKey
      }));
    } else if (state.role === 'player' && state.roomId && state.playerToken) {
      ws.send(JSON.stringify({
        type: 'subscribe',
        role: 'player',
        roomId: state.roomId,
        playerToken: state.playerToken
      }));
    }
  };

  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'state_update') {
        if (state.role === 'presenter') {
          state.presenterView = msg.payload;
          renderPresenter();
        } else if (state.role === 'player') {
          state.playerView = msg.payload;
          renderPlayer();
        }
      } else if (msg.type === 'event_ended') {
        alert(msg.message || 'Este evento foi encerrado pelo apresentador.');
        localStorage.removeItem('matrix_player_session');
        location.href = '/';
      }
    } catch {}
  };

  ws.onclose = () => {
    clearTimeout(state.wsReconnectTimer);
    state.wsReconnectTimer = setTimeout(() => {
      if (state.role) connectWebSocket();
    }, 2000);
  };
}

// --- Faixa de Cotações Estilo Bloomberg (45px, contínua, sem reiniciar a cada sync) ---
function updateTickerBar(market) {
  const bar = document.getElementById('ticker-bar');
  const track = document.getElementById('ticker-track');
  if (!market || !market.assets) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');

  const assets = Object.values(market.assets);
  const sig = assets.map(a => a.ticker).join(',');

  if (state.tickerSignature !== sig || track.children.length === 0) {
    state.tickerSignature = sig;
    const renderGroup = (suffix) => assets.map(a => `
      <span class="ticker-item" data-ticker="${a.ticker}-${suffix}">
        <span class="ticker-sym">${a.ticker}</span>
        <span class="ticker-price">${fmtBRL(a.price)}</span>
        <span class="ticker-chg flat">0,00%</span>
      </span>
    `).join('');
    track.innerHTML = renderGroup('a') + renderGroup('b');
  }

  // Atualiza valores in-place sem reiniciar a animação CSS
  for (const a of assets) {
    const pct = (a.changeBps || 0) / 100;
    const cls = pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat';
    const sign = pct > 0 ? '+' : '';
    const pctText = `${sign}${pct.toFixed(2).replace('.', ',')}%`;
    const priceText = fmtBRL(a.price);

    for (const suffix of ['a', 'b']) {
      const el = track.querySelector(`[data-ticker="${a.ticker}-${suffix}"]`);
      if (!el) continue;
      el.querySelector('.ticker-price').textContent = priceText;
      const chgEl = el.querySelector('.ticker-chg');
      chgEl.textContent = pctText;
      chgEl.className = `ticker-chg ${cls}`;
    }
  }
}

// --- Inicialização e Roteamento ---
async function init() {
  const params = new URLSearchParams(location.search);
  const inviteParam = params.get('invite');

  // Carrega catálogo
  try {
    state.catalog = await api('/api/catalog');
  } catch {}

  // Se veio por QR Code / link de convite
  if (inviteParam) {
    document.getElementById('join-invite-code').value = inviteParam.toUpperCase();
    try {
      const info = await api(`/api/invite/${encodeURIComponent(inviteParam)}`);
      const statusEl = document.getElementById('join-room-status');
      statusEl.classList.remove('hidden');
      statusEl.textContent = `Sala ${info.roomId} encontrada • Vagas ocupadas: ${info.joinedCount}/${info.maxPlayers}`;

      // Reconexão automática se já tiver token salvo para esta sala
      const savedPlr = JSON.parse(localStorage.getItem('matrix_player_session') || 'null');
      if (savedPlr && savedPlr.inviteCode === info.inviteCode && savedPlr.playerToken) {
        const res = await api('/api/join', {
          method: 'POST',
          body: { inviteCode: info.inviteCode, playerToken: savedPlr.playerToken }
        });
        enterPlayerMode(info.inviteCode, res);
        return;
      }
    } catch (err) {
      const errEl = document.getElementById('join-error');
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  } else {
    // Verifica sessão ativa salva
    const savedPres = JSON.parse(localStorage.getItem('matrix_presenter_session') || 'null');
    if (savedPres && savedPres.roomId && savedPres.presenterKey) {
      document.getElementById('resume-presenter-box').classList.remove('hidden');
      document.getElementById('resume-presenter-btn').onclick = async () => {
        try {
          state.roomId = savedPres.roomId;
          state.presenterKey = savedPres.presenterKey;
          const view = await api(`/api/rooms/${state.roomId}/presenter-state`);
          enterPresenterMode(savedPres.roomId, savedPres.presenterKey, view);
        } catch (e) {
          alert(e.message);
          localStorage.removeItem('matrix_presenter_session');
        }
      };
    }

    const savedPlr = JSON.parse(localStorage.getItem('matrix_player_session') || 'null');
    if (savedPlr && savedPlr.inviteCode && savedPlr.playerToken) {
      try {
        const res = await api('/api/join', {
          method: 'POST',
          body: { inviteCode: savedPlr.inviteCode, playerToken: savedPlr.playerToken }
        });
        enterPlayerMode(savedPlr.inviteCode, res);
        return;
      } catch {
        localStorage.removeItem('matrix_player_session');
      }
    }
  }

  bindLandingEvents();
  bindGlobalEvents();
}

function bindLandingEvents() {
  document.getElementById('create-room-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('create-error');
    errEl.classList.add('hidden');
    try {
      const maxPlayers = Number(document.getElementById('create-max-players').value) || 50;
      const res = await api('/api/rooms', { method: 'POST', body: { maxPlayers } });
      localStorage.setItem('matrix_presenter_session', JSON.stringify({
        roomId: res.roomId,
        presenterKey: res.presenterKey
      }));
      enterPresenterMode(res.roomId, res.presenterKey, res.state);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  const joinNonce = 'nonce-' + Math.random().toString(36).slice(2);
  document.getElementById('join-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('join-error');
    errEl.classList.add('hidden');
    try {
      const inviteCode = document.getElementById('join-invite-code').value.trim().toUpperCase();
      const name = document.getElementById('join-player-name').value.trim();
      const res = await api('/api/join', {
        method: 'POST',
        body: { inviteCode, name, clientNonce: joinNonce }
      });
      enterPlayerMode(inviteCode, res);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });
}

function bindGlobalEvents() {
  document.getElementById('ticker-pause-btn').addEventListener('click', () => {
    state.tickerPaused = !state.tickerPaused;
    const track = document.getElementById('ticker-track');
    const btn = document.getElementById('ticker-pause-btn');
    track.classList.toggle('paused', state.tickerPaused);
    btn.setAttribute('aria-pressed', String(state.tickerPaused));
    btn.textContent = state.tickerPaused ? '▶ Retomar' : '⏸ Pausar';
  });

  document.querySelectorAll('[data-close-modal]').forEach(btn => {
    btn.addEventListener('click', () => {
      document.getElementById(btn.dataset.closeModal).classList.add('hidden');
    });
  });
}

// ==========================================
// MODO APRESENTADOR & PROJEÇÃO
// ==========================================
function enterPresenterMode(roomId, presenterKey, view) {
  state.role = 'presenter';
  state.roomId = roomId;
  state.presenterKey = presenterKey;
  state.presenterView = view;

  document.getElementById('screen-landing').classList.add('hidden');
  document.getElementById('screen-player').classList.add('hidden');
  document.getElementById('screen-presenter').classList.remove('hidden');

  buildBoardHotspots(view.boardSquares || []);
  bindPresenterEvents();
  renderPresenter();
  connectWebSocket();
}

function buildBoardHotspots(squares) {
  const container = document.getElementById('board-hotspots');
  container.innerHTML = squares.map(sq => `
    <button type="button"
      class="board-hotspot"
      data-pos="${sq.position}"
      style="left:${sq.x}%; top:${sq.y}%;"
      title="Casa ${sq.position}: ${sq.name} (${sq.type.toUpperCase()})">
    </button>
  `).join('');

  container.querySelectorAll('.board-hotspot').forEach(btn => {
    btn.addEventListener('click', () => {
      const pos = Number(btn.dataset.pos);
      const sq = squares[pos];
      if (sq && ['acoes', 'fiis', 'fatos', 'coringa', 'bens', 'miscelania', 'auditoria'].includes(sq.type)) {
        document.getElementById('pres-card-category').value = sq.type;
      }
    });
  });
}

let presenterEventsBound = false;
function bindPresenterEvents() {
  if (presenterEventsBound) return;
  presenterEventsBound = true;

  const openQrModal = async (large = false) => {
    const inviteCode = state.presenterView.room.inviteCode;
    const data = await api(`/api/qrcode?inviteCode=${encodeURIComponent(inviteCode)}`);
    document.getElementById('qr-img').src = data.qrDataUrl;
    document.getElementById('qr-img').style.maxWidth = large ? '380px' : '260px';
    document.getElementById('qr-invite-code').textContent = inviteCode;
    document.getElementById('qr-join-url').textContent = data.joinUrl;
    document.getElementById('modal-qr').classList.remove('hidden');
  };

  document.getElementById('btn-show-qr').onclick = () => openQrModal(false);
  document.getElementById('btn-project-qr').onclick = () => openQrModal(true);

  document.getElementById('btn-copy-link').onclick = async () => {
    const inviteCode = state.presenterView.room.inviteCode;
    const link = `${location.origin}/?invite=${encodeURIComponent(inviteCode)}`;
    try {
      await navigator.clipboard.writeText(link);
      showPresenterFeedback(`Link único copiado: ${link}`);
    } catch {
      showPresenterFeedback(`Link único: ${link}`);
    }
  };

  document.getElementById('btn-toggle-projector').onclick = () => {
    document.body.classList.toggle('projector-mode');
  };

  document.getElementById('btn-toggle-entries').onclick = async () => {
    const cur = state.presenterView.room.status;
    if (cur === 'ended') return;
    const nextStatus = cur === 'open' ? 'closed_entries' : 'open';
    state.presenterView = await api(`/api/rooms/${state.roomId}/status`, {
      method: 'POST',
      body: { status: nextStatus }
    });
    renderPresenter();
  };

  document.getElementById('btn-end-event').onclick = async () => {
    if (!confirm('Deseja encerrar o evento? Isso bloqueará o acesso de todos os participantes imediatamente.')) return;
    state.presenterView = await api(`/api/rooms/${state.roomId}/status`, {
      method: 'POST',
      body: { status: 'ended' }
    });
    renderPresenter();
  };

  document.getElementById('btn-roll-dice').onclick = async () => {
    try {
      const res = await api(`/api/rooms/${state.roomId}/roll`, { method: 'POST', body: {} });
      state.presenterView = res.state;
      state.previewedCard = null;
      renderPresenter();
    } catch (err) {
      showPresenterFeedback(err.message, true);
    }
  };

  document.getElementById('btn-draw-card').onclick = async () => {
    try {
      const category = document.getElementById('pres-card-category').value;
      const res = await api(`/api/rooms/${state.roomId}/draw-card`, {
        method: 'POST',
        body: { category }
      });
      state.previewedCard = res.card;
      renderPresenterCardStage();
    } catch (err) {
      showPresenterFeedback(err.message, true);
    }
  };

  document.getElementById('btn-close-round').onclick = async () => {
    try {
      const res = await api(`/api/rooms/${state.roomId}/close-round`, { method: 'POST', body: {} });
      state.presenterView = res.state;
      renderPresenter();
      showPresenterFeedback(`Rodada encerrada. Participantes que não decidiram: ${res.undecidedCount}.`);
    } catch (err) {
      showPresenterFeedback(err.message, true);
    }
  };

  document.getElementById('btn-apply-scenario').onclick = async () => {
    try {
      const scenario = document.getElementById('pres-market-scenario').value;
      state.presenterView = await api(`/api/rooms/${state.roomId}/market-scenario`, {
        method: 'POST',
        body: { scenario, tickNow: true }
      });
      renderPresenter();
      showPresenterFeedback(`Cenário de mercado alterado para "${scenario}".`);
    } catch (err) {
      showPresenterFeedback(err.message, true);
    }
  };

  document.getElementById('btn-undo').onclick = async () => {
    try {
      state.presenterView = await api(`/api/rooms/${state.roomId}/undo`, { method: 'POST', body: {} });
      renderPresenter();
      showPresenterFeedback('Último lançamento desfeito.');
    } catch (err) {
      showPresenterFeedback(err.message, true);
    }
  };
}

function showPresenterFeedback(msg, isError = false) {
  const el = document.getElementById('pres-feedback');
  el.textContent = msg;
  el.className = isError ? 'error-banner' : 'info-banner';
  el.classList.remove('hidden');
}

function renderPresenter() {
  const view = state.presenterView;
  if (!view) return;

  updateTickerBar(view.market);

  const { room, players, boardSquares } = view;
  document.getElementById('pres-room-id').textContent = `${room.roomId} (Convite: ${room.inviteCode})`;
  document.getElementById('pres-round').textContent = room.roundNumber;
  document.getElementById('pres-square-name').textContent = room.activeSquareName;
  document.getElementById('pres-square-cat').textContent = room.activeCategory.toUpperCase();

  const statusLabels = {
    open: 'Entradas Abertas',
    closed_entries: 'Entradas Fechadas',
    ended: 'Evento Encerrado'
  };
  document.getElementById('pres-room-status').textContent = statusLabels[room.status] || room.status;
  document.getElementById('btn-toggle-entries').textContent = room.status === 'open' ? 'Fechar Novas Entradas' : 'Reabrir Entradas';
  document.getElementById('btn-toggle-entries').disabled = room.status === 'ended';
  document.getElementById('btn-roll-dice').disabled = room.hasPendingDebt || room.status === 'ended';

  // Sincroniza seletor de categoria com a casa atual
  const catSelect = document.getElementById('pres-card-category');
  if ([...catSelect.options].some(o => o.value === room.activeCategory)) {
    catSelect.value = room.activeCategory;
  }

  // Dados e nota de ajuste Início
  if (room.lastDice) {
    const diceEls = document.getElementById('pres-dice-display').querySelectorAll('.die');
    room.lastDice.values.forEach((v, idx) => {
      if (diceEls[idx]) diceEls[idx].textContent = v;
    });
  }
  const moveNoteEl = document.getElementById('pres-move-note');
  if (room.lastMoveInfo?.adjustmentNote) {
    moveNoteEl.textContent = room.lastMoveInfo.adjustmentNote;
    moveNoteEl.classList.remove('hidden');
  } else {
    moveNoteEl.classList.add('hidden');
  }

  // Posição proporcional do peão compartilhado
  const sq = boardSquares[room.pawnPosition] || boardSquares[0];
  const pawn = document.getElementById('shared-pawn');
  if (sq && pawn) {
    pawn.style.left = `${sq.x}%`;
    pawn.style.top = `${sq.y}%`;
  }
  document.querySelectorAll('.board-hotspot').forEach(el => {
    el.classList.toggle('active', Number(el.dataset.pos) === room.pawnPosition);
  });

  // Status de decisões da rodada
  const undecidedEl = document.getElementById('pres-undecided-info');
  if (view.activeCardEvent && view.activeCardEvent.status === 'open') {
    undecidedEl.textContent = `Oferta aberta (${view.activeCardEvent.cardId}): ${room.undecidedCount} participante(s) ainda não decidiram.`;
  } else {
    undecidedEl.textContent = '';
  }

  // Lista de Participantes
  document.getElementById('pres-present-count').textContent = room.presentCount;
  document.getElementById('pres-total-count').textContent = room.totalJoinedCount;
  document.getElementById('pres-max-players').textContent = room.maxPlayers;

  const listEl = document.getElementById('pres-players-list');
  listEl.innerHTML = players.map(p => `
    <div class="player-row-card ${p.isWinner ? 'winner' : ''} ${p.presence === 'away' ? 'away' : ''}">
      <div class="row-between">
        <strong>#${p.seatNumber} ${escapeHtml(p.name)}</strong>
        <span class="badge">${escapeHtml(p.profession)}</span>
      </div>
      <div class="row-between small-muted">
        <span>Passiva: <strong class="cyan-text">${fmtBRL(p.passiveIncomeD)}</strong></span>
        <span>Desp.: <strong class="copper-text">${fmtBRL(p.totalExpensesF)}</strong></span>
      </div>
      <div class="row-between small-muted">
        <span>Caixa: ${fmtBRL(p.caixaCentavos)} | CDB: ${fmtBRL(p.cdbCentavos)}</span>
        <span>${p.offerDecision ? `Rodada: <strong>${p.offerDecision}</strong>` : ''}</span>
      </div>
      ${p.pendingDebtCentavos > 0 ? `<div class="copper-text"><strong>Pendência obrigatória: ${fmtBRL(p.pendingDebtCentavos)}</strong></div>` : ''}
      ${p.isWinner ? `<div class="gold-text"><strong>🏆 VENCEDOR(A)!</strong></div>` : ''}
      <div class="btn-row" style="margin-top:6px;">
        <button type="button" class="btn btn-outline btn-sm" data-toggle-presence="${p.playerId}" data-cur="${p.presence}">
          ${p.presence === 'present' ? 'Retirar da espera' : 'Reativar na rodada'}
        </button>
      </div>
    </div>
  `).join('');

  listEl.querySelectorAll('[data-toggle-presence]').forEach(btn => {
    btn.onclick = async () => {
      const next = btn.dataset.cur === 'present' ? 'away' : 'present';
      state.presenterView = await api(`/api/rooms/${state.roomId}/player-presence`, {
        method: 'POST',
        body: { playerId: btn.dataset.togglePresence, presence: next }
      });
      renderPresenter();
    };
  });

  renderPresenterCardStage();
}

function renderPresenterCardStage() {
  const stage = document.getElementById('pres-card-stage');
  const card = state.previewedCard;
  const activeEvt = state.presenterView?.activeCardEvent;

  if (!card && !activeEvt) {
    stage.classList.add('hidden');
    return;
  }
  stage.classList.remove('hidden');

  if (card) {
    const mr = card.marketRule;
    const pctChoices = mr && mr.percentages && mr.percentages.length > 1
      ? `<label>Escolha a variação percentual:</label>
         <select id="card-choice-pct">${mr.percentages.map(p => `<option value="${p}">${p > 0 ? '+' : ''}${p}%</option>`).join('')}</select>`
      : '';

    const allAssets = Object.values(state.presenterView.market.assets);
    const singleChoice = mr && mr.scope === 'single'
      ? `<label>Escolha o ativo afetado:</label>
         <select id="card-choice-ticker">${allAssets.map(a => `<option value="${a.ticker}">${a.ticker} — ${a.name}</option>`).join('')}</select>`
      : '';

    const sectors = [...new Set(allAssets.map(a => a.sector))];
    const sectorChoice = mr && mr.scope === 'sector'
      ? `<label>Escolha o setor afetado:</label>
         <select id="card-choice-sector">${sectors.map(s => `<option value="${s}">${s.toUpperCase()}</option>`).join('')}</select>`
      : '';

    stage.innerHTML = `
      <div class="row-between">
        <span class="gold-tag">PRÉ-VISUALIZAÇÃO • ${card.id}</span>
        <button type="button" id="btn-release-card" class="btn btn-primary">Liberar Carta para Todos</button>
      </div>
      <div class="card-popup-body">
        ${card.imageUrl ? `<img src="${card.imageUrl}" class="card-art-img" alt="${card.id}" />` : ''}
        <div>
          <h3>${escapeHtml(card.titulo || card.empresa || card.fundo || card.nome || card.id)}</h3>
          <div class="card-destaque">${escapeHtml(card.destaque || card.custoTotal || card.gastoMensal || '')}</div>
          <p>${escapeHtml(card.narrativa || card.observacao || '')}</p>
          <div class="stack-form">${pctChoices}${singleChoice}${sectorChoice}</div>
        </div>
      </div>
    `;

    document.getElementById('btn-release-card').onclick = async () => {
      try {
        const chosenPercent = document.getElementById('card-choice-pct') ? Number(document.getElementById('card-choice-pct').value) : undefined;
        const chosenTicker = document.getElementById('card-choice-ticker') ? document.getElementById('card-choice-ticker').value : undefined;
        const chosenSector = document.getElementById('card-choice-sector') ? document.getElementById('card-choice-sector').value : undefined;

        const res = await api(`/api/rooms/${state.roomId}/release-card`, {
          method: 'POST',
          body: { cardId: card.id, chosenPercent, chosenTicker, chosenSector }
        });
        state.previewedCard = null;
        state.presenterView = res.state;
        renderPresenter();
        showPresenterFeedback(`Carta ${card.id} liberada e aplicada.`);
      } catch (err) {
        showPresenterFeedback(err.message, true);
      }
    };
  } else if (activeEvt) {
    stage.innerHTML = `
      <div class="row-between">
        <span class="gold-tag">CARTA LIBERADA • ${activeEvt.cardId} (${activeEvt.status === 'open' ? 'ABERTA' : 'ENCERRADA'})</span>
      </div>
      <div class="card-popup-body">
        ${activeEvt.imageUrl ? `<img src="${activeEvt.imageUrl}" class="card-art-img" alt="${activeEvt.cardId}" />` : ''}
        <div>
          <h3>${escapeHtml(activeEvt.titulo)}</h3>
          <div class="card-destaque">${escapeHtml(activeEvt.destaque)}</div>
          <p>${escapeHtml(activeEvt.narrativa)}</p>
          <p class="small-muted">${escapeHtml(activeEvt.observacao)}</p>
        </div>
      </div>
    `;
  }
}

// ==========================================
// INTERFACE DO PARTICIPANTE (CELULAR / DESKTOP)
// ==========================================
function enterPlayerMode(inviteCode, joinResponse) {
  state.role = 'player';
  state.roomId = joinResponse.roomId;
  state.playerId = joinResponse.playerId;
  state.playerToken = joinResponse.playerToken;
  state.playerView = joinResponse.state;

  localStorage.setItem('matrix_player_session', JSON.stringify({
    inviteCode,
    roomId: joinResponse.roomId,
    playerId: joinResponse.playerId,
    playerToken: joinResponse.playerToken
  }));

  document.getElementById('screen-landing').classList.add('hidden');
  document.getElementById('screen-presenter').classList.add('hidden');
  document.getElementById('screen-player').classList.remove('hidden');

  bindPlayerEvents();
  renderPlayer();
  connectWebSocket();
}

let playerEventsBound = false;
function bindPlayerEvents() {
  if (playerEventsBound) return;
  playerEventsBound = true;

  // Abas
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      switchPlayerTab(btn.dataset.tab);
    });
  });

  // Impressão
  document.getElementById('btn-print-statement').onclick = () => window.print();

  // Pop-up da carta
  document.getElementById('btn-open-card-modal').onclick = () => {
    if (state.playerView?.activeCardEvent) {
      openCardPopup(state.playerView.activeCardEvent);
    }
  };

  document.getElementById('btn-go-decision').onclick = () => {
    if (state.playerView?.activeCardEvent) {
      navigateToEventTarget(state.playerView.activeCardEvent);
    }
  };

  // Transferências
  document.getElementById('transfer-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const msgEl = document.getElementById('transfer-msg');
    msgEl.classList.add('hidden');
    try {
      const fromAccount = document.getElementById('tr-from').value;
      const toAccount = document.getElementById('tr-to').value;
      const amountReais = Number(document.getElementById('tr-amount').value);
      const amountCentavos = Math.round(amountReais * 100);

      const res = await api(`/api/rooms/${state.roomId}/transfer`, {
        method: 'POST',
        body: { fromAccount, toAccount, amountCentavos, opId: genOpId() }
      });
      state.playerView = res.state;
      document.getElementById('tr-amount').value = '';
      msgEl.textContent = `Transferência de ${fmtBRL(res.transferredCentavos)} concluída.${res.settledGoods?.length ? ' Pendência obrigatória quitada automaticamente!' : ''}`;
      msgEl.className = 'success-banner';
      msgEl.classList.remove('hidden');
      renderPlayer();
    } catch (err) {
      msgEl.textContent = err.message;
      msgEl.className = 'error-banner';
      msgEl.classList.remove('hidden');
    }
  });

  document.getElementById('btn-transfer-all-caixa').onclick = async () => {
    const msgEl = document.getElementById('transfer-msg');
    msgEl.classList.add('hidden');
    try {
      const toAccount = document.getElementById('tr-to').value === 'caixa' ? 'cdb' : document.getElementById('tr-to').value;
      const res = await api(`/api/rooms/${state.roomId}/transfer`, {
        method: 'POST',
        body: { fromAccount: 'caixa', toAccount, transferAllCaixa: true, opId: genOpId() }
      });
      state.playerView = res.state;
      msgEl.textContent = `Todo o caixa (${fmtBRL(res.transferredCentavos)}) foi transferido para ${toAccount.toUpperCase()}.${res.settledGoods?.length ? ' Pendência obrigatória quitada!' : ''}`;
      msgEl.className = 'success-banner';
      msgEl.classList.remove('hidden');
      renderPlayer();
    } catch (err) {
      msgEl.textContent = err.message;
      msgEl.className = 'error-banner';
      msgEl.classList.remove('hidden');
    }
  };

  // Compra: atualização dinâmica de prévia
  ['buy-ticker', 'buy-qty', 'buy-source'].forEach(id => {
    document.getElementById(id).addEventListener('change', updateBuyPreview);
    document.getElementById(id).addEventListener('input', updateBuyPreview);
  });

  document.getElementById('buy-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const blockEl = document.getElementById('buy-block-reason');
    const okEl = document.getElementById('buy-success-msg');
    blockEl.classList.add('hidden');
    okEl.classList.add('hidden');
    try {
      const ticker = document.getElementById('buy-ticker').value;
      const quantity = Number(document.getElementById('buy-qty').value);
      const sourceAccount = document.getElementById('buy-source').value;

      const res = await api(`/api/rooms/${state.roomId}/buy`, {
        method: 'POST',
        body: { ticker, quantity, sourceAccount, opId: genOpId() }
      });
      state.playerView = res.state;
      okEl.textContent = `Compra de ${NUM_FMT.format(quantity)}x ${ticker} confirmada! Você pode fazer outra compra nesta oferta ou clicar em "Concluir Minhas Compras".`;
      okEl.classList.remove('hidden');
      renderPlayer();
    } catch (err) {
      blockEl.textContent = err.message;
      blockEl.classList.remove('hidden');
    }
  });

  document.getElementById('btn-pass-offer').onclick = async () => {
    const blockEl = document.getElementById('buy-block-reason');
    blockEl.classList.add('hidden');
    try {
      const res = await api(`/api/rooms/${state.roomId}/pass`, {
        method: 'POST',
        body: { mode: 'pass', opId: genOpId() }
      });
      state.playerView = res.state;
      renderPlayer();
    } catch (err) {
      blockEl.textContent = err.message;
      blockEl.classList.remove('hidden');
    }
  };

  document.getElementById('btn-finish-buys').onclick = async () => {
    try {
      const res = await api(`/api/rooms/${state.roomId}/pass`, {
        method: 'POST',
        body: { mode: 'finish', opId: genOpId() }
      });
      state.playerView = res.state;
      renderPlayer();
      switchPlayerTab('tab-demonstrativo');
    } catch (err) {
      const blockEl = document.getElementById('buy-block-reason');
      blockEl.textContent = err.message;
      blockEl.classList.remove('hidden');
    }
  };

  // Venda: atualização dinâmica de prévia e confirmação com trava de cotação
  ['sell-ticker', 'sell-qty'].forEach(id => {
    document.getElementById(id).addEventListener('change', updateSellPreview);
    document.getElementById(id).addEventListener('input', updateSellPreview);
  });

  let pendingSellQuote = null;
  document.getElementById('sell-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const blockEl = document.getElementById('sell-block-reason');
    const okEl = document.getElementById('sell-success-msg');
    blockEl.classList.add('hidden');
    okEl.classList.add('hidden');

    const ticker = document.getElementById('sell-ticker').value;
    const quantity = Number(document.getElementById('sell-qty').value);
    const asset = state.playerView.market.assets[ticker];

    try {
      const res = await api(`/api/rooms/${state.roomId}/sell`, {
        method: 'POST',
        body: {
          ticker,
          quantity,
          expectedQuoteVersion: pendingSellQuote?.quoteVersion ?? asset.quoteVersion,
          expectedPriceCentavos: pendingSellQuote?.priceCentavos ?? asset.price,
          opId: genOpId()
        }
      });
      pendingSellQuote = null;
      state.playerView = res.state;
      okEl.textContent = `Venda concluída! Valor líquido de ${fmtBRL(res.sale.netProceedsCentavos)} creditado no caixa.`;
      okEl.classList.remove('hidden');
      renderPlayer();
    } catch (err) {
      if (err.code === 'QUOTE_CHANGED') {
        pendingSellQuote = {
          priceCentavos: err.latestPriceCentavos,
          quoteVersion: err.latestQuoteVersion
        };
        updateSellPreview();
      }
      blockEl.textContent = err.message;
      blockEl.classList.remove('hidden');
    }
  });
}

function switchPlayerTab(tabId) {
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tabId));
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('hidden', p.id !== tabId));
}

function navigateToEventTarget(evt) {
  if (evt.actionTarget === 'buy') {
    switchPlayerTab('tab-operar');
    document.getElementById('section-buy').scrollIntoView({ behavior: 'smooth' });
  } else if (evt.actionTarget === 'goods') {
    switchPlayerTab('tab-bens');
  } else if (evt.actionTarget === 'expense') {
    switchPlayerTab('tab-demonstrativo');
    document.getElementById('row-exp-misc').scrollIntoView({ behavior: 'smooth' });
  } else if (evt.actionTarget === 'dependents') {
    switchPlayerTab('tab-demonstrativo');
    document.getElementById('row-exp-deps').scrollIntoView({ behavior: 'smooth' });
  } else if (evt.actionTarget === 'cash') {
    switchPlayerTab('tab-demonstrativo');
    document.getElementById('section-cash-accounts').scrollIntoView({ behavior: 'smooth' });
  } else {
    switchPlayerTab('tab-demonstrativo');
  }
}

function openCardPopup(evt) {
  document.getElementById('modal-card-cat').textContent = `${evt.cardId} • ${evt.tag}`;
  document.getElementById('modal-card-title').textContent = evt.titulo;
  document.getElementById('modal-card-destaque').textContent = evt.destaque || '';
  document.getElementById('modal-card-narrative').textContent = evt.narrativa || '';
  document.getElementById('modal-card-obs').textContent = evt.observacao || '';

  const imgEl = document.getElementById('modal-card-img');
  if (evt.imageUrl) {
    imgEl.src = evt.imageUrl;
    imgEl.classList.remove('hidden');
  } else {
    imgEl.classList.add('hidden');
  }

  const effEl = document.getElementById('modal-card-effects');
  if (evt.effects && evt.effects.length > 0) {
    effEl.innerHTML = evt.effects.slice(0, 8).map(ef => `
      <div>• <strong>${ef.ticker}</strong>: ${fmtBRL(ef.before)} → ${fmtBRL(ef.after)} | Prov.: ${fmtDivUnit(ef.divAfter)}/mês ${ef.calibration ? '(calibrado)' : ''}</div>
    `).join('') + (evt.effects.length > 8 ? `<div>... e mais ${evt.effects.length - 8} ativos.</div>` : '');
  } else {
    effEl.innerHTML = '';
  }

  const btn = document.getElementById('modal-card-action-btn');
  const labels = {
    buy: 'Ir para Compra de Ativos',
    goods: 'Ver Bens Materiais e Pendências',
    expense: 'Ver Despesas no Demonstrativo',
    cash: 'Ver Caixa Disponível',
    statement: 'Conferir Demonstrativo'
  };
  btn.textContent = labels[evt.actionTarget] || 'Ir para Demonstrativo';
  btn.onclick = () => {
    document.getElementById('modal-card').classList.add('hidden');
    navigateToEventTarget(evt);
  };

  document.getElementById('modal-card').classList.remove('hidden');
}

function renderPlayer() {
  const view = state.playerView;
  if (!view) return;

  updateTickerBar(view.market);

  const { player, activeCardEvent } = view;
  const s = player.summary;

  document.getElementById('plr-name').textContent = player.name;
  document.getElementById('plr-profession').textContent = `${player.profession} • Vaga #${player.seatNumber}`;

  // Rendas (A-E)
  document.getElementById('val-salary-a').textContent = fmtBRL(s.salaryA);
  document.getElementById('val-interest-b').textContent = fmtBRL(s.interestTotalB);
  document.getElementById('val-dividends-c').textContent = fmtBRL(s.dividendsTotalC);
  document.getElementById('val-abono-info').textContent = fmtBRL(player.abonoCentavos);
  document.getElementById('val-ferias-info').textContent = fmtBRL(player.feriasCentavos);
  document.getElementById('val-passive-d').textContent = fmtBRL(s.passiveIncomeD);
  document.getElementById('val-total-income-e').textContent = fmtBRL(s.totalIncomeE);

  // Despesas (F)
  document.getElementById('val-exp-ir').textContent = fmtBRL(player.expenses.imposto_renda);
  document.getElementById('val-exp-inss').textContent = fmtBRL(player.expenses.inss);
  document.getElementById('val-exp-servicos').textContent = fmtBRL(player.expenses.servicos);
  document.getElementById('val-exp-alimentacao').textContent = fmtBRL(player.expenses.alimentacao);
  document.getElementById('val-exp-cartao').textContent = fmtBRL(player.expenses.cartao_credito);
  document.getElementById('val-exp-veiculos').textContent = fmtBRL(player.expenses.veiculos);
  document.getElementById('val-exp-misc').textContent = fmtBRL(s.miscExpense);
  document.getElementById('label-exp-deps').textContent = `DEPENDENTES: ${s.dependentsCount} × ${fmtBRL(s.dependentUnitCost)}`;
  document.getElementById('val-exp-deps').textContent = fmtBRL(s.dependentsExpense);
  document.getElementById('val-total-expenses-f').textContent = fmtBRL(s.totalExpensesF);

  // Fluxo de Caixa (G) & Progresso de Vitória
  document.getElementById('val-cashflow-g').textContent = fmtBRL(s.monthlyCashFlowG);
  const pctGoal = s.totalExpensesF > 0 ? Math.min(100, Math.round((s.passiveIncomeD / s.totalExpensesF) * 100)) : 100;
  document.getElementById('goal-pct-label').textContent = `${pctGoal}% (${fmtBRL(s.passiveIncomeD)} / ${fmtBRL(s.totalExpensesF)})`;
  document.getElementById('goal-progress-bar').style.width = `${pctGoal}%`;

  // Caixa e Contas
  document.getElementById('val-caixa').textContent = fmtBRL(player.caixaCentavos);
  document.getElementById('val-cdb-principal').textContent = fmtBRL(player.cdbCentavos);
  document.getElementById('val-cdb-interest').textContent = `+ ${fmtBRL(s.cdbInterest)}/mês`;
  document.getElementById('val-poup-principal').textContent = fmtBRL(player.poupancaCentavos);
  document.getElementById('val-poup-interest').textContent = `+ ${fmtBRL(s.poupancaInterest)}/mês`;

  // Tabela de Ações e FIIs (mínimo 15 linhas)
  const tbody = document.getElementById('holdings-tbody');
  const rows = [];
  for (const h of s.holdings) {
    rows.push(`
      <tr>
        <td><strong>${h.ticker}</strong> • ${escapeHtml(h.name)}</td>
        <td class="num">${fmtBRL(h.totalCostCentavos)}</td>
        <td class="num">${NUM_FMT.format(h.quantity)}</td>
        <td class="num">${fmtDivUnit(h.currentDivMicro)}</td>
        <td class="num cyan-text"><strong>${fmtBRL(h.posDivCentavos)}</strong></td>
        <td class="num">${fmtBRL(h.avgPriceCentavos)}</td>
        <td class="num">${fmtBRL(h.currentPriceCentavos)}</td>
      </tr>
    `);
  }
  while (rows.length < 15) {
    rows.push(`
      <tr class="empty-slot">
        <td>—</td><td class="num">—</td><td class="num">—</td><td class="num">—</td><td class="num">—</td><td class="num">—</td><td class="num">—</td>
      </tr>
    `);
  }
  tbody.innerHTML = rows.join('');
  document.getElementById('val-total-invested').textContent = fmtBRL(s.totalInvestedCentavos);
  document.getElementById('val-total-dividends-foot').textContent = fmtBRL(s.dividendsTotalC);
  document.getElementById('val-portfolio-market').textContent = fmtBRL(s.currentPortfolioValueCentavos);

  // Dívida obrigatória pendente
  const pendingDebts = (player.pendingGoods || []).filter(g => g.status === 'pending');
  const debtBanner = document.getElementById('plr-debt-banner');
  if (pendingDebts.length > 0) {
    const totalDebt = pendingDebts.reduce((acc, g) => acc + g.custoCentavos, 0);
    debtBanner.innerHTML = `⚠️ <strong>Pendência Obrigatória no CDB:</strong> ${pendingDebts.map(g => `${g.nome} (${fmtBRL(g.custoCentavos)})`).join(', ')}. Saldo atual no CDB: ${fmtBRL(player.cdbCentavos)}. Venda investimentos ou transfira para o CDB (total necessário: ${fmtBRL(totalDebt)}) para quitar automaticamente.`;
    debtBanner.classList.remove('hidden');
  } else {
    debtBanner.classList.add('hidden');
  }

  // Evento ativo da rodada e pop-up automático ao liberar nova carta
  const evtBanner = document.getElementById('plr-event-banner');
  if (activeCardEvent) {
    evtBanner.classList.remove('hidden');
    document.getElementById('plr-evt-tag').textContent = `${activeCardEvent.cardId} • ${activeCardEvent.tag}`;
    document.getElementById('plr-evt-title').textContent = activeCardEvent.titulo;
    document.getElementById('plr-evt-summary').textContent = activeCardEvent.destaque || activeCardEvent.narrativa;

    if (state.lastSeenEventId !== activeCardEvent.id) {
      state.lastSeenEventId = activeCardEvent.id;
      openCardPopup(activeCardEvent);
    }
  } else {
    evtBanner.classList.add('hidden');
  }

  // Formulário de Compra
  renderBuySection(view);

  // Formulário de Venda
  renderSellSection(view);

  // Bens Materiais
  renderGoodsSection(player);

  // Histórico Temporal
  renderHistorySection(player);

  // Comemoração individual de vitória (uma única vez)
  if (s.isWinner && !localStorage.getItem(`matrix_won_${state.roomId}_${player.playerId}`)) {
    localStorage.setItem(`matrix_won_${state.roomId}_${player.playerId}`, '1');
    showVictoryPopup(player, s);
  }
}

function renderBuySection(view) {
  const evt = view.activeCardEvent;
  const closedMsg = document.getElementById('buy-closed-msg');
  const form = document.getElementById('buy-form');

  if (!evt || evt.status !== 'open' || !evt.allowBuy || !evt.assets?.length) {
    closedMsg.classList.remove('hidden');
    form.classList.add('hidden');
    return;
  }

  closedMsg.classList.add('hidden');
  form.classList.remove('hidden');

  const tickerSel = document.getElementById('buy-ticker');
  const prevVal = tickerSel.value;
  tickerSel.innerHTML = evt.assets.map(t => {
    const a = view.market.assets[t];
    const p = evt.offerPrices?.[t] ?? a.price;
    const dy = p > 0 ? ((a.divMicro / 1000) / p * 100).toFixed(2).replace('.', ',') : '0,00';
    return `<option value="${t}">${t} — ${escapeHtml(a.name)} • ${fmtBRL(p)} • ${fmtDivUnit(a.divMicro)}/mês • DY ${dy}% a.m.</option>`;
  }).join('');
  if (prevVal && evt.assets.includes(prevVal)) {
    tickerSel.value = prevVal;
  }

  const finishBtn = document.getElementById('btn-finish-buys');
  if (evt.myDecision === 'bought' || evt.myDecision === 'done') {
    finishBtn.classList.remove('hidden');
  } else {
    finishBtn.classList.add('hidden');
  }

  updateBuyPreview();
}

function updateBuyPreview() {
  const view = state.playerView;
  if (!view || !view.activeCardEvent) return;
  const ticker = document.getElementById('buy-ticker').value;
  const asset = view.market.assets[ticker];
  if (!asset) return;

  const qtyInput = document.getElementById('buy-qty');
  if (asset.kind === 'acoes') {
    qtyInput.step = '1000';
    if (Number(qtyInput.value) < 1000) qtyInput.value = '1000';
  } else {
    qtyInput.step = '1';
    if (Number(qtyInput.value) < 1) qtyInput.value = '1';
  }

  const qty = Number(qtyInput.value) || 0;
  const src = document.getElementById('buy-source').value;
  const offerPrice = view.activeCardEvent.offerPrices?.[ticker] ?? asset.price;
  const totalCost = qty * offerPrice;
  const addedDiv = Math.round((qty * asset.divMicro) / 1000);

  const avail = src === 'cdb' ? view.player.cdbCentavos : src === 'poupanca' ? view.player.poupancaCentavos : view.player.caixaCentavos;
  const unitStep = asset.kind === 'acoes' ? 1000 : 1;
  const maxAff = offerPrice > 0 ? Math.floor(avail / (unitStep * offerPrice)) * unitStep : 0;

  document.getElementById('prev-buy-price').textContent = fmtBRL(offerPrice);
  document.getElementById('prev-buy-cost').textContent = fmtBRL(totalCost);
  document.getElementById('prev-buy-div').textContent = fmtBRL(addedDiv);
  document.getElementById('prev-buy-avail').textContent = fmtBRL(avail);
  document.getElementById('prev-buy-max').textContent = `${NUM_FMT.format(maxAff)} un.`;
}

function renderSellSection(view) {
  const holdings = view.player.summary.holdings || [];
  document.getElementById('val-carry-loss').textContent = fmtBRL(view.player.accumulatedLossCentavos);

  const emptyMsg = document.getElementById('sell-empty-msg');
  const form = document.getElementById('sell-form');
  if (holdings.length === 0) {
    emptyMsg.classList.remove('hidden');
    form.classList.add('hidden');
    return;
  }

  emptyMsg.classList.add('hidden');
  form.classList.remove('hidden');

  const sel = document.getElementById('sell-ticker');
  const prev = sel.value;
  sel.innerHTML = holdings.map(h => `
    <option value="${h.ticker}">${h.ticker} — ${escapeHtml(h.name)} (${NUM_FMT.format(h.quantity)} un. • PM ${fmtBRL(h.avgPriceCentavos)})</option>
  `).join('');
  if (prev && holdings.some(h => h.ticker === prev)) {
    sel.value = prev;
  }
  updateSellPreview();
}

function updateSellPreview() {
  const view = state.playerView;
  if (!view) return;
  const ticker = document.getElementById('sell-ticker').value;
  const holding = (view.player.summary.holdings || []).find(h => h.ticker === ticker);
  const asset = view.market.assets[ticker];
  if (!holding || !asset) return;

  const qtyInput = document.getElementById('sell-qty');
  qtyInput.max = String(holding.quantity);
  if (Number(qtyInput.value) > holding.quantity) {
    qtyInput.value = String(holding.quantity);
  }
  const qty = Math.max(1, Math.min(holding.quantity, Number(qtyInput.value) || 1));

  const gross = qty * asset.price;
  const propCost = qty === holding.quantity
    ? holding.totalCostCentavos
    : Math.round((holding.totalCostCentavos * qty) / holding.quantity);
  const pnl = gross - propCost;
  const carry = view.player.accumulatedLossCentavos || 0;
  const comp = pnl > 0 ? Math.min(pnl, carry) : 0;
  const taxable = pnl > 0 ? pnl - comp : 0;
  const tax = Math.round(taxable * 0.15);
  const net = gross - tax;
  const diffPct = holding.avgPriceCentavos > 0 ? ((asset.price - holding.avgPriceCentavos) / holding.avgPriceCentavos) * 100 : 0;

  document.getElementById('prev-sell-owned').textContent = NUM_FMT.format(holding.quantity);
  document.getElementById('prev-sell-avg').textContent = fmtBRL(holding.avgPriceCentavos);
  document.getElementById('prev-sell-price').textContent = fmtBRL(asset.price);
  document.getElementById('prev-sell-diff').textContent = `${diffPct >= 0 ? '+' : ''}${diffPct.toFixed(2).replace('.', ',')}%`;
  document.getElementById('prev-sell-gross').textContent = fmtBRL(gross);
  document.getElementById('prev-sell-pnl').textContent = fmtBRL(pnl);
  document.getElementById('prev-sell-comp').textContent = fmtBRL(comp);
  document.getElementById('prev-sell-tax').textContent = fmtBRL(tax);
  document.getElementById('prev-sell-net').textContent = fmtBRL(net);
}

function renderGoodsSection(player) {
  const pending = (player.pendingGoods || []).filter(g => g.status === 'pending');
  const owned = player.goods || [];
  document.getElementById('plr-goods-badge').textContent = owned.length + pending.length;

  const pList = document.getElementById('pending-goods-list');
  if (pending.length === 0) {
    pList.innerHTML = '<div class="small-muted">Nenhuma cobrança obrigatória pendente.</div>';
  } else {
    pList.innerHTML = pending.map(g => `
      <div class="good-card pending">
        <div class="row-between">
          <strong>⚠️ PENDÊNCIA: ${escapeHtml(g.nome)} (${g.cardId})</strong>
          <strong class="copper-text">${fmtBRL(g.custoCentavos)}</strong>
        </div>
        <p class="small-muted">Aguardando saldo suficiente no CDB (atual: ${fmtBRL(player.cdbCentavos)}) para quitação automática única.</p>
      </div>
    `).join('');
  }

  const oList = document.getElementById('owned-goods-list');
  if (owned.length === 0) {
    oList.innerHTML = '<div class="small-muted">Nenhum bem material adquirido ainda.</div>';
  } else {
    oList.innerHTML = owned.map(g => `
      <div class="good-card">
        <div class="row-between">
          <strong>${escapeHtml(g.nome)} (${g.cardId})</strong>
          <span>Custo: ${fmtBRL(g.custoCentavos)}</span>
        </div>
        <div class="row-between small-muted" style="margin-top:6px;">
          <span>${g.vendavel ? `Revenda ao banco: ${fmtBRL(g.valorRevendaCentavos)}` : 'Sem revenda prevista'}</span>
          ${g.vendavel && !g.sold ? `<button type="button" class="btn btn-outline btn-sm" data-resell-good="${g.id}">Revender ao Banco</button>` : (g.sold ? '<span>Revendido</span>' : '')}
        </div>
      </div>
    `).join('');

    oList.querySelectorAll('[data-resell-good]').forEach(btn => {
      btn.onclick = async () => {
        try {
          const res = await api(`/api/rooms/${state.roomId}/resell-good`, {
            method: 'POST',
            body: { goodId: btn.dataset.resellGood, opId: genOpId() }
          });
          state.playerView = res.state;
          renderPlayer();
        } catch (err) {
          alert(err.message);
        }
      };
    });
  }
}

function renderHistorySection(player) {
  const list = document.getElementById('history-list');
  list.innerHTML = (player.history || []).map(h => `
    <div class="history-item">
      <div class="row-between">
        <strong>${escapeHtml(h.title)}</strong>
        <span class="badge">Rodada ${h.round}</span>
      </div>
      <p class="small-muted">${escapeHtml(h.detail)}</p>
      <div class="small-muted">
        Caixa: ${fmtBRL(h.caixaAfter)} • Renda Passiva: <span class="cyan-text">${fmtBRL(h.passiveAfter)}</span> • Despesas: <span class="copper-text">${fmtBRL(h.expensesAfter)}</span> • Fluxo: <strong>${fmtBRL(h.cashFlowAfter)}</strong>
      </div>
    </div>
  `).join('');
}

function showVictoryPopup(player, summary) {
  document.getElementById('victory-player-name').textContent = `${player.name} (${player.profession})`;
  document.getElementById('victory-passive').textContent = fmtBRL(summary.passiveIncomeD);
  document.getElementById('victory-expenses').textContent = fmtBRL(summary.totalExpensesF);
  document.getElementById('modal-victory').classList.remove('hidden');

  if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    launchConfetti();
  }
}

function launchConfetti() {
  const canvas = document.getElementById('confetti-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  canvas.width = canvas.offsetWidth || 440;
  canvas.height = canvas.offsetHeight || 360;
  const colors = ['#22d3ee', '#facc15', '#ea7c47', '#38bdf8', '#fde047'];
  const pieces = Array.from({ length: 75 }, () => ({
    x: Math.random() * canvas.width,
    y: Math.random() * canvas.height - canvas.height,
    w: 7 + Math.random() * 6,
    h: 5 + Math.random() * 5,
    vy: 2 + Math.random() * 3,
    vx: -1 + Math.random() * 2,
    color: colors[Math.floor(Math.random() * colors.length)]
  }));

  let frames = 0;
  function step() {
    if (frames++ > 180) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const p of pieces) {
      p.x += p.vx;
      p.y += p.vy;
      if (p.y > canvas.height) p.y = -10;
      ctx.fillStyle = p.color;
      ctx.fillRect(p.x, p.y, p.w, p.h);
    }
    requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

init();
