# CloudyPhone Relay (WIP)

Relay mínimo em Node.js para engenharia reversa do protocolo do CloudyPhone/LinkPhone.

## Rodar local

```bash
npm install
npm start
```

Servidor: `ws://localhost:8787`

## Status

- [x] WebSocket server
- [x] Log de mensagens recebidas/enviadas
- [x] Resposta mínima para `hello` -> `ready`
- [x] `ping` -> `pong`
- [ ] Fluxo de auth real (`challenge` / Mojang / token)
- [ ] Contatos/lookup
- [ ] Chat, grupos, chamadas, RTC, mídia, Tok

## Observações

- O cliente usa JSON com campo `t` (tipo da mensagem, nome da classe em camelCase).
- Este é um esqueleto inicial baseado em engenharia reversa do cliente; o payload de `ready/limits` pode precisar ajuste conforme o cliente real.
- Para uso fora do PC, exponha com túnel (`wss://`) ou hospede em um serviço com WebSocket.
