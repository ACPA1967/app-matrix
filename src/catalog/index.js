import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');

function loadJson(filename) {
  return JSON.parse(fs.readFileSync(path.join(DATA_DIR, filename), 'utf-8'));
}

export const PROFISSOES = loadJson('01_Profissoes.json');
export const ATIVOS_INICIAIS = loadJson('02_Ativos_Iniciais.json');
export const CARTAS_CATALOGO = loadJson('03_Cartas_Catalogo_Completo.json');
export const TABULEIRO_CASAS = loadJson('04_Tabuleiro_28_Casas.json');
export const REGRAS_ECONOMICAS = loadJson('05_Regras_Economicas.json');
export const EFEITOS_EXEMPLOS = loadJson('06_Efeitos_Exemplos_Por_Carta.json');

export const PROFISSOES_MAP = new Map(PROFISSOES.map(p => [p.profissao, p]));
export const ATIVOS_MAP = new Map(ATIVOS_INICIAIS.map(a => [a.ticker, a]));
export const CARTAS_MAP = new Map(CARTAS_CATALOGO.map(c => [c.id, c]));
export const EXEMPLOS_MAP = new Map(EFEITOS_EXEMPLOS.map(e => [e.id, e]));

// Map card ID to public image URL
const FOLDER_BY_CAT = {
  acoes: 'acoes',
  fiis: 'fiis',
  fatos: 'fatos',
  coringa: 'coringa',
  bens: 'bens',
  miscelania: 'miscelania',
  inicio: 'inicio',
  ferias: 'ferias',
  pagamento: 'pagamento',
  abono: 'abono',
  auditoria: 'auditoria'
};

export function getCardImageUrl(card) {
  const folder = FOLDER_BY_CAT[card.category];
  if (!folder) return null;
  return `/assets/cards/${folder}/${card.id}.png`;
}

export function parseBRLToCentavos(str) {
  if (typeof str === 'number') return Math.round(str * 100);
  if (!str) return 0;
  const clean = String(str)
    .replace(/R\$/g, '')
    .replace(/\s+/g, '')
    .replace(/\./g, '')
    .replace(',', '.');
  const val = Number(clean);
  if (Number.isNaN(val)) return 0;
  return Math.round(val * 100);
}

export function parseBRLToMicro(str) {
  if (typeof str === 'number') return Math.round(str * 100000);
  if (!str) return 0;
  const clean = String(str)
    .replace(/R\$/g, '')
    .replace(/\s+/g, '')
    .replace(/\./g, '')
    .replace(',', '.');
  const val = Number(clean);
  if (Number.isNaN(val)) return 0;
  return Math.round(val * 100000);
}

// Audit catalog on load
export function auditCatalog() {
  const errors = [];
  if (PROFISSOES.length !== 6) errors.push(`Esperadas 6 profissoes, encontradas ${PROFISSOES.length}`);
  if (ATIVOS_INICIAIS.length !== 27) errors.push(`Esperados 27 ativos, encontrados ${ATIVOS_INICIAIS.length}`);
  if (CARTAS_CATALOGO.length !== 185) errors.push(`Esperadas 185 cartas, encontradas ${CARTAS_CATALOGO.length}`);
  if (TABULEIRO_CASAS.length !== 28) errors.push(`Esperadas 28 casas no tabuleiro, encontradas ${TABULEIRO_CASAS.length}`);

  for (const p of PROFISSOES) {
    const desp = Object.values(p.despesas).reduce((acc, v) => acc + v, 0);
    if (desp !== p.despesas_totais_iniciais) {
      errors.push(`Profissao ${p.profissao}: soma despesas ${desp} != ${p.despesas_totais_iniciais}`);
    }
    const juros = Math.round(p.cdb_inicial * 0.008 + p.poupanca_inicial * 0.005);
    if (juros !== p.juros_mensais_iniciais) {
      errors.push(`Profissao ${p.profissao}: juros ${juros} != ${p.juros_mensais_iniciais}`);
    }
    const fluxo = (p.salario + juros) - desp;
    if (fluxo !== p.fluxo_caixa_inicial) {
      errors.push(`Profissao ${p.profissao}: fluxo ${fluxo} != ${p.fluxo_caixa_inicial}`);
    }
  }

  for (const a of ATIVOS_INICIAIS) {
    const maxDy = a.kind === 'fiis' ? 1.5 : 3.0;
    const dy = (a.divMicro / 1000) / a.price * 100;
    if (dy > maxDy + 0.001) {
      errors.push(`Ativo ${a.ticker}: DY inicial ${dy.toFixed(3)}% excede teto ${maxDy}%`);
    }
  }

  for (const c of CARTAS_CATALOGO) {
    if (c.category === 'acoes' || c.category === 'fiis') {
      const priceCent = parseBRLToCentavos(c.preco || c.cotacao);
      const divMicro = parseBRLToMicro(c.dividendoMensal);
      if (priceCent <= 0 || divMicro < 0) {
        errors.push(`Carta ${c.id}: preco ou dividendo invalido`);
      }
      const dy = (divMicro / 1000) / priceCent * 100;
      const maxDy = c.category === 'fiis' ? 1.5 : 3.0;
      if (dy > maxDy + 0.01) {
        errors.push(`Carta ${c.id} (${c.ticker}): DY ${dy.toFixed(3)}% excede teto ${maxDy}%`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}
