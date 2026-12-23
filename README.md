# TempQueue for YouTube

Extensão para Google Chrome (**Manifest V3**, Vanilla JS puro, sem etapa de build) que salva temporariamente a **Queue (fila de reprodução)** atual do YouTube, restaura sem criar playlists permanentes na sua conta, marca vídeos assistidos automaticamente e sincroniza entre desktop e notebook.

## Recursos por Versão

### v1 — Captura, Restauração e Auto-Delete
- **Captura em dois pontos:** botão **Salvar Fila Temp** injetado no cabeçalho da Queue (tanto em `/watch` quanto no `ytd-miniplayer`) e botão **Salvar Fila Atual** no popup.
- **Restauração sem poluir playlists:** usa o endpoint temporário `youtube.com/watch_videos?video_ids=...` (até 50 vídeos não assistidos por fila).
- **Rastreamento automático:** monitora o player HTML5 ignorando anúncios (`.ad-showing` / `.ad-interrupting`), marca o vídeo como assistido ao atingir 85% ou `ended` e remove o save automaticamente quando todos os vídeos forem concluídos, exibindo um toast de confirmação.
- **Gerenciamento no popup:** edição inline do nome da fila, barra de progresso, lista expansível com thumbnail, marcação manual e remoção individual.

### v2 — Minuto Exato, Merge de Sessão e Atalho
- **Salvamento de timestamp (`resumeTime` + `pendingSeek`):** grava o segundo atual de reprodução e retoma automaticamente no ponto exato após o redirecionamento do YouTube (aguardando eventuais anúncios terminarem).
- **Atualizar Save existente:** botão **Atualizar Save** no cabeçalho da Queue e **Atualizar com Fila Atual** no popup, mesclando novos vídeos da fila com a sessão ativa sem perder os vídeos já marcados como assistidos.
- **Atalho de teclado (`Alt+Shift+Q`):** cria um novo save ou atualiza a sessão ativa mesmo com foco dentro do player, com badge de aviso caso a aba precise ser recarregada.

### v3 — Sincronização Híbrida (`sync` + `local`)
- **Extension ID fixo:** campo `"key"` no `manifest.json` garante o mesmo ID em qualquer computador.
- **Armazenamento híbrido (`storage.js`):**
  - `chrome.storage.sync`: armazena cada fila em sua própria chave (`save_<id>`) com serialização compacta para caber no limite de 8 KB por item (mesmo com 50 vídeos) e cota total de 100 KB.
  - `chrome.storage.local`: mantém `activeSessionId`, `pendingSeek` e `localResumeCache` isolados por dispositivo, sincronizando o timestamp para a nuvem apenas em `pause`, `visibilitychange`, `pagehide` ou conclusão do vídeo.
- **Atualização em tempo real:** alterações feitas em um PC aparecem automaticamente no outro via `chrome.storage.onChanged`, com indicador de uso da nuvem no rodapé do popup.

---

## Instalação (Desktop e Notebook)

### Pré-requisitos
- Google Chrome logado na **mesma conta Google** nos dois computadores.
- Sincronização de **Extensões** ativada em `chrome://settings/syncSetup/advanced`.

### Passo a passo
1. Clone o repositório no computador:
   ```bash
   git clone [https://github.com/SEU_USUARIO/yt-temp-queue.git](https://github.com/SEU_USUARIO/yt-temp-queue.git)
   ```
2. No Chrome, acesse `chrome://extensions/`.
3. Ative o **Modo do desenvolvedor** (canto superior direito).
4. Clique em **Carregar sem compactação** (*Load unpacked*) e selecione a pasta clonada.
5. Confirme se o **ID** da extensão exibido no card é idêntico nos dois PCs.
6. Acesse `chrome://extensions/shortcuts` e confira se o atalho `Alt+Shift+Q` está atribuído ao comando da extensão.

---

## Como Atualizar o Código entre os PCs

Quando fizer alterações em um computador e enviar para o GitHub, basta atualizar no outro:

```bash
git pull
```

Depois, abra `chrome://extensions/`, clique no ícone de atualizar (**↻**) no card da **TempQueue for YouTube** e recarregue (**F5**) as abas abertas do YouTube.

---

## Estrutura do Projeto

- `manifest.json` — Configuração Manifest V3, permissões, atalho `commands` e chave pública `"key"`.
- `storage.js` — Camada híbrida (`chrome.storage.sync` + `chrome.storage.local`), compactação UTF-8, migração automática e métricas de cota.
- `background.js` — Service Worker responsável por captura, merge, restauração, auto-delete e atalho de teclado.
- `content.js` / `content.css` — Leitura do DOM do YouTube (`/watch` e miniplayer), injeção de botões, toasts, proteção contra anúncios e aplicação de `pendingSeek`.
- `popup/` — Interface Dark Mode em PT-BR com lista de saves, progresso, timestamp e uso da nuvem.
- `icons/` — Ícones PNG em 16x16, 48x48 e 128x128.