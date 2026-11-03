<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Padrões do Projeto JUH

1. **STACK:** Ubuntu/WSL, Node.js 24, Next.js 16, React, TypeScript, Tailwind CSS, ESLint e Git. Banco de dados planejado: PostgreSQL com Supabase.

2. **ORGANIZAÇÃO:** utilizar `src/app` para rotas, `src/components` para componentes reutilizáveis, `src/features` para funcionalidades por domínio e `src/lib` para integrações e utilitários. Criar diretórios apenas quando necessários.

3. **ARQUITETURA:** priorizar componentes pequenos, TypeScript tipado, código legível, interfaces responsivas e acessibilidade.

4. **DESENVOLVIMENTO:** trabalhar incrementalmente, implementando uma tarefa delimitada por vez. Antes de cada mudança, explicar o plano e os arquivos afetados. Depois, apresentar o que mudou, os testes realizados e os resultados.

5. **AUTORIZAÇÃO:** não executar push, pull, merge, commit, comandos destrutivos, migrações de banco, alterações em serviços externos ou instalação de novas dependências sem autorização expressa.

6. **SEGURANÇA:** nunca expor senhas, tokens ou chaves de API; não revelar conteúdo de arquivos `.env`; não colocar segredos no código do frontend.

7. **QUALIDADE:** testar e revisar as alterações, preservar arquivos existentes e não executar correções automáticas de dependências que possam quebrar compatibilidade.

8. **IA:** usar integrações com OpenAI e Gemini futuramente pelo backend, com controle de custos, tratamento de erros e proteção das chaves.

9. **LEGISLAÇÃO:** priorizar fontes oficiais, distinguir texto legal de explicações geradas por IA e não apresentar respostas geradas como se fossem leis oficiais.

10. **IDIOMA:** explicar alterações, decisões e resultados em português brasileiro.
