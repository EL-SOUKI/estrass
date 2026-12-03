# Estrass

Espaço de estudos jurídicos com cronômetro de foco, meta diária e calendário de evidências de estudo e descansos planejados. A página inicial exibe o tempo semanal de estudo e a sequência atual com os registros deste navegador.

## Instalação e desenvolvimento

Com o NVM carregado, instale a versão indicada pelo repositório se precisar e selecione-a no terminal atual. O projeto usa Node.js 24.22.3.

```bash
nvm install
nvm use
npm ci
npm run dev
```

Abra [localhost:3000](http://localhost:3000). A instalação usa o `package-lock.json`. O build também precisa de acesso ao Google Fonts para baixar Geist e Geist Mono.

## Arquitetura e dados

- `src/app` contém as rotas `/`, `/estudos` e `/calendario`. O frontend usa Next.js App Router, React, TypeScript e Tailwind CSS.
- `src/features/estudos` reúne o motor de foco, o controlador, a meta diária, o histórico oficial e a fila de recuperação de confirmações. Os blocos precisam ser confirmados dentro da janela exibida para contar.
- `src/features/calendario` projeta as evidências e os descansos planejados no fuso `America/Sao_Paulo`. Um histórico parcial mostra os registros reconhecidos com ressalva. A meta e o resumo mensal dependem de uma leitura completa.
- `src/features/streak` contém as regras de sequência, com testes próprios.

Metas, evidências, fila de recuperação e registros do calendário ficam no `localStorage`, por origem e perfil do navegador. Uma confirmação já protegida na fila pode ser recuperada ao reabrir Estudos. Limpar os dados do site remove essa persistência. Os registros dependem do armazenamento e do relógio locais. A aplicação atual funciona sem conta, banco de dados ou sincronização entre dispositivos.

Web Locks exige um navegador compatível e contexto seguro (HTTPS ou localhost). O bloqueio coordena instâncias da aplicação na mesma origem e partição de armazenamento.

## Testes e integração contínua

```bash
npm test
npm run verify
```

`npm test` executa a suíte nativa do Node.js. `npm run verify` roda lint, geração de tipos das rotas, TypeScript, testes e build. Para verificar tipos separadamente, execute `npm run typegen && npm run typecheck`. O GitHub Actions usa a versão de Node da `.nvmrc`, roda `npm ci` e repete as verificações a cada push e pull request.

## Smoke test de produção

Com as dependências já instaladas, use um perfil de navegador descartável e mantenha a mesma origem durante o teste.

```bash
nvm use
npm run build && npm start -- --hostname 127.0.0.1
```

1. Abra [localhost:3000](http://localhost:3000) e visite `/`, `/estudos` e `/calendario`. Confira a navegação e o console.
2. Em Estudos, escolha a duração antes de iniciar. Pause, retome e confirme dois blocos no prazo. Confira o crédito em Estudos e a classificação **Estudou** no Calendário.
3. Recarregue as duas rotas e confira a persistência. Com uma sessão aberta, tente iniciar em outra aba da mesma origem. Encerre a primeira e confirme que a segunda agora pode iniciar.
4. No Calendário, escolha uma data futura sem estudo validado, planeje um descanso e recarregue a rota. Confira que o descanso persistiu e que o cancelamento está disponível.
