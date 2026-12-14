# Matrix Financeira • Dividendos

Aplicativo web multiplayer presencial para imersão em educação financeira. Um apresentador conduz a partida em computador/projetor com tabuleiro compartilhado de 28 casas e até 50 participantes individuais operam suas carteiras e demonstrativos financeiros pelo próprio celular.

## Arquitetura do Projeto

- `src/catalog/` — Fonte única da verdade (Single Source of Truth) contendo `01_Profissoes.json` (6 profissões), `02_Ativos_Iniciais.json` (27 ativos fictícios), `03_Cartas_Catalogo_Completo.json` (185 cartas), `04_Tabuleiro_28_Casas.json` (28 posições com coordenadas proporcionais), `05_Regras_Economicas.json` e `06_Efeitos_Exemplos_Por_Carta.json`, além do validador `auditCatalog()`.
- `src/domain/finance.js` — Motor matemático em inteiros exatos (centavos de BRL e micro-BRL 1/100.000), cálculo de rendas (A–E), despesas (F), fluxo de caixa (G), juros de CDB (0,8% a.m.) e Poupança (0,5% a.m.), preço médio ponderado, validação de lotes (ações em lotes de 1.000; FIIs em unidades inteiras), imposto educativo de 15% após compensação de prejuízos e verificação de condição de vitória.
- `src/domain/gameEngine.js` — Regras de movimentação com 3 dados, ajuste automático ao cair em `INÍCIO` (avança 1 casa extra e explica o ajuste), casas especiais (`PAGAMENTO`, `ABONO`, `FÉRIAS`, `FILHO(A)`, `MISCELÂNEA`, `AUDITORIA`), cobranças obrigatórias de `BENS MATERIAIS` no CDB com bloqueio de rodada e quitação automática, compras sucessivas, encerramento de rodada e histórico temporal.
- `src/market/tickerEngine.js` — Simulador de cotações compartilhadas com cenários (`lateral`, `alta`, `queda`, `alta_forte`, `queda_forte`, `ciclos`), oscilação limitada a ±5% da última referência de âncora, sensibilidade setorial de proventos e calibragem de teto de DY (2,85% na referência para ações / 3% teto; 1,425% na referência para FIIs / 1,5% teto).
- `src/persistence/store.js` — Persistência em SQLite (`node:sqlite` com WAL) e fila de bloqueio atômico por sala (`withRoomLock`) para garantir concorrência segura em 50 entradas simultâneas e reconexão idempotente.
- `src/server/index.js` — Servidor HTTP + WebSocket em tempo real, geração de QR Code e isolamento de autenticação entre apresentador e cada participante.
- `public/` — Interface responsiva (Painel do Apresentador + Modo Projeção + Demonstrativo Mobile/Desktop com faixa Bloomberg de 45px, impressão limpa e celebração de vitória).

## Como Executar

### Requisitos
- Node.js **22.0.0 ou superior** (utiliza `node:sqlite` e `node:test` nativos).

### Instalação e Inicialização
```bash
cd matrix-financeira-dividendos
npm install
npm start
```

O servidor iniciará por padrão em `http://0.0.0.0:3000`.

### Variáveis de Ambiente
| Variável | Padrão | Descrição |
| :--- | :--- | :--- |
| `PORT` | `3000` | Porta HTTP/WebSocket do servidor |
| `HOST` | `0.0.0.0` | Interface de rede para escuta (permite acesso via Wi-Fi local pelos celulares) |
| `DB_PATH` | `./data/matrix.db` | Caminho do arquivo de banco de dados SQLite |

### Publicação em Produção
1. Configure um proxy reverso (Nginx, Caddy ou plataforma PaaS como Render/Railway/Fly.io) com suporte a **HTTPS** e **WebSockets (`Upgrade` / `Connection`)**.
2. Defina `DB_PATH` apontando para um volume persistente.
3. Acesse a URL pública pelo computador do apresentador, crie a sala (1 a 50 vagas) e projete o QR Code.

## Testes Automatizados
Execute a suíte de testes automatizados:
```bash
npm test
```

## Status de Verificação e Limitações Conhecidas
- **Testes automatizados executados:** Auditoria de catálogo (6 profissões, 27 ativos, 185 cartas, 28 casas), 50 entradas simultâneas atômicas, reconexão sem duplicação de saldo, bloqueio de acesso após encerramento do evento, compras sucessivas, cálculo de preço médio ponderado, passar oportunidade antes e depois de comprar, vendas parciais, compensação de prejuízos, imposto educativo de 15%, cobrança obrigatória de bens materiais no CDB com bloqueio e quitação automática, ajuste de parada em `INÍCIO` e todas as categorias de cartas.
- **Ainda não verificados neste ambiente:** Testes visuais interativos em navegadores desktop/mobile e testes físicos com leitura de QR Code em aparelhos reais (iPhone/Safari e Android/Chrome) em rede Wi-Fi de evento presencial.
