import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  createInitialRoomState,
  drawRandomProfession,
  createPlayerRecord
} from '../domain/gameEngine.js';

let DatabaseSync = null;
try {
  const sqlite = await import('node:sqlite');
  DatabaseSync = sqlite.DatabaseSync;
} catch {
  DatabaseSync = null;
}

export class GameStore {
  constructor({ dbPath = path.join(process.cwd(), 'data', 'matrix.db') } = {}) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.rooms = new Map();
    this.inviteIndex = new Map(); // inviteCode -> roomId
    this.roomLocks = new Map(); // roomId -> Promise chain for strict atomic serialization
    this.snapshots = new Map(); // roomId -> array of previous serialized states for presenter undo

    if (DatabaseSync) {
      this.db = new DatabaseSync(this.dbPath);
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS rooms (
          room_id TEXT PRIMARY KEY,
          invite_code TEXT UNIQUE NOT NULL,
          status TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          state_json TEXT NOT NULL
        );
      `);
      this._loadFromSqlite();
    } else {
      this.jsonBackupPath = this.dbPath + '.json';
      this._loadFromJson();
    }
  }

  _loadFromSqlite() {
    const rows = this.db.prepare('SELECT room_id, invite_code, state_json FROM rooms').all();
    for (const row of rows) {
      try {
        const room = JSON.parse(row.state_json);
        this.rooms.set(room.roomId, room);
        this.inviteIndex.set(room.inviteCode, room.roomId);
      } catch (e) {
        console.error('Erro ao carregar sala do SQLite:', row.room_id, e);
      }
    }
  }

  _loadFromJson() {
    if (fs.existsSync(this.jsonBackupPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.jsonBackupPath, 'utf-8'));
        for (const room of Object.values(raw)) {
          this.rooms.set(room.roomId, room);
          this.inviteIndex.set(room.inviteCode, room.roomId);
        }
      } catch (e) {
        console.error('Erro ao carregar backup JSON:', e);
      }
    }
  }

  _persistRoom(room) {
    const serialized = JSON.stringify(room);
    if (this.db) {
      const stmt = this.db.prepare(`
        INSERT INTO rooms (room_id, invite_code, status, updated_at, state_json)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(room_id) DO UPDATE SET
          status = excluded.status,
          updated_at = excluded.updated_at,
          state_json = excluded.state_json
      `);
      stmt.run(room.roomId, room.inviteCode, room.status, Date.now(), serialized);
    } else {
      const all = {};
      for (const [id, r] of this.rooms.entries()) {
        all[id] = r;
      }
      fs.writeFileSync(this.jsonBackupPath, JSON.stringify(all, null, 2), 'utf-8');
    }
  }

  saveUndoSnapshot(room) {
    if (!this.snapshots.has(room.roomId)) {
      this.snapshots.set(room.roomId, []);
    }
    const list = this.snapshots.get(room.roomId);
    list.push(JSON.stringify(room));
    if (list.length > 25) list.shift();
  }

  undoLastRoomChange(roomId) {
    return this.withRoomLock(roomId, (room) => {
      const list = this.snapshots.get(roomId);
      if (!list || list.length === 0) {
        throw new Error('Não há lançamento anterior para desfazer.');
      }
      const prevJson = list.pop();
      const restored = JSON.parse(prevJson);
      this.rooms.set(roomId, restored);
      this._persistRoom(restored);
      return restored;
    });
  }

  // Serializa operações por sala para garantir atomicidade absoluta (inclusive 50 entradas simultâneas)
  withRoomLock(roomId, fn) {
    const prev = this.roomLocks.get(roomId) || Promise.resolve();
    const next = prev.then(async () => {
      const room = this.rooms.get(roomId);
      if (!room) {
        const err = new Error('Sala não encontrada.');
        err.statusCode = 404;
        throw err;
      }
      const result = await fn(room);
      this._persistRoom(room);
      return result;
    });
    this.roomLocks.set(roomId, next.catch(() => {}));
    return next;
  }

  createRoom({ maxPlayers = 50 } = {}) {
    const roomId = crypto.randomBytes(4).toString('hex').toUpperCase();
    const presenterKey = 'pres_' + crypto.randomBytes(16).toString('hex');
    const inviteCode = crypto.randomBytes(5).toString('hex').toUpperCase();

    const room = createInitialRoomState({
      roomId,
      presenterKey,
      inviteCode,
      maxPlayers
    });

    this.rooms.set(roomId, room);
    this.inviteIndex.set(inviteCode, roomId);
    this._persistRoom(room);
    return room;
  }

  getRoom(roomId) {
    return this.rooms.get(roomId) || null;
  }

  getRoomByInviteCode(inviteCode) {
    const id = this.inviteIndex.get(String(inviteCode || '').toUpperCase());
    return id ? this.rooms.get(id) : null;
  }

  // Reserva atômica de vaga ou reconexão idempotente sem duplicar profissão/saldo
  joinOrReconnectByInvite(inviteCode, { name, playerToken, clientNonce } = {}) {
    const room = this.getRoomByInviteCode(inviteCode);
    if (!room) {
      const err = new Error('Convite inválido ou sala inexistente.');
      err.statusCode = 404;
      throw err;
    }

    return this.withRoomLock(room.roomId, (lockedRoom) => {
      if (lockedRoom.status === 'ended') {
        const err = new Error('Este evento já foi encerrado pelo apresentador.');
        err.statusCode = 403;
        throw err;
      }

      // 1. Tentativa de reconexão via token individual existente
      if (playerToken) {
        const existing = Object.values(lockedRoom.players).find(p => p.token === playerToken);
        if (existing) {
          existing.presence = 'present';
          return {
            reconnected: true,
            room: lockedRoom,
            player: existing
          };
        }
      }

      // 2. Proteção contra clique repetido com mesmo clientNonce
      if (clientNonce) {
        const byNonce = Object.values(lockedRoom.players).find(p => p.clientNonce === clientNonce);
        if (byNonce) {
          byNonce.presence = 'present';
          return {
            reconnected: true,
            room: lockedRoom,
            player: byNonce
          };
        }
      }

      // 3. Verifica se novas entradas estão abertas
      if (lockedRoom.status === 'closed_entries') {
        const err = new Error('As entradas para novas vagas estão fechadas pelo apresentador.');
        err.statusCode = 403;
        throw err;
      }

      const cleanName = String(name || '').trim();
      if (cleanName.length < 2) {
        const err = new Error('Informe seu nome (mínimo 2 caracteres) para entrar.');
        err.statusCode = 400;
        throw err;
      }

      // 4. Verifica limite atômico de vagas (1 a maxPlayers)
      const currentCount = lockedRoom.seatOrder.length;
      if (currentCount >= lockedRoom.maxPlayers) {
        const err = new Error(`Todas as ${lockedRoom.maxPlayers} vagas desta sala já foram preenchidas.`);
        err.statusCode = 409;
        throw err;
      }

      const seatNumber = currentCount + 1;
      const playerId = `jogador-${seatNumber}`;
      const token = 'plr_' + crypto.randomBytes(18).toString('hex');

      // Sorteio aleatório uniforme entre as 6 profissões (independente do número do jogador)
      const prof = drawRandomProfession();
      const player = createPlayerRecord({
        playerId,
        seatNumber,
        name: cleanName,
        token,
        professionObj: prof
      });
      if (clientNonce) player.clientNonce = clientNonce;

      lockedRoom.players[playerId] = player;
      lockedRoom.seatOrder.push(playerId);

      // Se houver oferta aberta no momento em que o jogador entra, inclui como elegível para decidir
      if (lockedRoom.activeCardEvent && lockedRoom.activeCardEvent.status === 'open') {
        if (!lockedRoom.activeCardEvent.eligibleIds.includes(playerId)) {
          lockedRoom.activeCardEvent.eligibleIds.push(playerId);
        }
      }

      return {
        reconnected: false,
        room: lockedRoom,
        player
      };
    });
  }

  close() {
    if (this.db && typeof this.db.close === 'function') {
      this.db.close();
    }
  }
}
