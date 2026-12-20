# FROST STORE

Loja gamer em desenvolvimento. O backend usa Node.js, Express e SQLite para catálogo, estoque, pedidos e itens digitais. O checkout permanece restrito ao Sandbox do AbacatePay até concluir testes e revisão por um responsável adulto.

## Executar

1. Use Node.js 22 ou superior.
2. Execute `npm install`.
3. Copie `.env.example` para `.env`.
4. Configure as variáveis privadas no servidor, nunca no HTML ou GitHub.
5. Execute `npm start` e abra a URL do servidor.

## Funcionalidades no código

- Catálogo público lido do SQLite (`GET /api/products`).
- Preços calculados no backend a partir do banco; o navegador envia apenas IDs e quantidades.
- Estoque reservado dentro de transação ao criar pedido.
- Pedidos e itens persistidos no SQLite.
- Contas de cliente: cadastro e login com senha derivada por scrypt e sessão em cookie HttpOnly/Secure/SameSite.
- Histórico de pedidos e saldo de Frost Points persistidos no SQLite; pontos são creditados uma única vez após confirmação de pagamento para pedidos feitos com conta autenticada (R$ 1 gasto = 100 FP).
- Avaliações exibidas nos detalhes do produto; clientes autenticados podem avaliar somente pedidos pagos elegíveis, com uma avaliação por produto/pedido/cliente.
- Cupons reservam o uso enquanto o pedido aguarda pagamento; só contam como utilizados após confirmação e são liberados em pedidos rejeitados ou falhos.
- Cupons percentuais com limite de usos e validade, gerenciados no painel administrativo.
- Painel administrativo conectado: filtros de pedidos por status, detalhes do pedido, resumo financeiro, ticket médio, estoque digital disponível/reservado/entregue, relatórios por período e produtos mais vendidos.
- Gerenciamento de catálogo no painel: criar, editar, arquivar produtos, adicionar códigos digitais e remover apenas códigos ainda disponíveis.
- Catálogo sem produtos de demonstração: o banco inicia vazio e os seis itens fictícios do seed antigo são desativados automaticamente na migração.
- Imagens de produtos armazenadas no SQLite do servidor, com upload/substituição/remoção pelo painel (PNG/JPG/WEBP até 1 MB); todos os visitantes veem a mesma imagem.
- Produtos em destaque e ofertas temporárias com preço promocional e data de validade; o servidor valida a oferta e aplica o preço promocional também no pedido, não apenas na tela.
- Detalhes individuais do produto com descrição, condições, estoque, preço/oferta e avaliações; a página calcula a nota média e mostra a quantidade de avaliações.
- Histórico de Frost Points separado entre pontos ganhos e utilizados/reservados, com explicação da regra de conversão e aviso após compra confirmada quando houver pontos creditados.
- Histórico administrativo de alterações em produtos, estoque e cupons, sem registrar os códigos secretos.
- Área administrativa: o atalho Ctrl+Shift+A solicita o token administrativo. O token é enviado apenas em memória na aba e as rotas de alteração exigem Bearer token.
- Cabeçalhos de segurança HTTP, ocultação da identificação do Express e HTTPS Strict-Transport-Security quando a conexão chega por TLS.
- Limites persistidos no SQLite: painel (5 tentativas de entrada/15 min e 300 chamadas administrativas/15 min por IP), login (10/15 min), cadastro (5/hora), criação de pedido (15/15 min), Pix (10/15 min) e webhook AbacatePay (120/min). Respostas bloqueadas retornam HTTP 429 e Retry-After.
- Limpeza de sessões expiradas durante novos logins/cadastros e tratamento seguro de cookies malformados.
- Backup automático do SQLite após a inicialização e a cada 24 horas, mantendo até 7 cópias locais com permissões restritas; com credenciais privadas S3 completas, também envia cada cópia para um bucket externo usando criptografia AES256 no servidor.
- Cadastro de itens digitais privados pelo painel: em cada produto, use **Adicionar códigos** e cole um código por linha. Os códigos ficam no banco do servidor e não são retornados no catálogo.
- Criação de Pix pelo servidor na API v2 da AbacatePay, com `externalId` vinculado ao pedido; a chave privada nunca vai ao navegador.
- Webhook v2 `transparent.completed`, com verificação do secret e da assinatura HMAC-SHA256 sobre o corpo bruto, além de conferência do ID externo, cobrança, valor e Modo Teste.
- Os itens digitais reservados só são marcados como entregues após o webhook confirmar pagamento aprovado.
- A entrega exige token de acesso aleatório específico do pedido e só é retornada depois do status pago.

## Rotas

- `GET /api/health`
- `GET /api/products`
- `POST /api/admin/login`
- `POST/PATCH/DELETE /api/admin/products`
- `POST /api/admin/products/:id/digital-items`
- `POST /api/orders` — aceita `redeem_points` para resgate autenticado.
- `POST /api/orders/:id/pix`
- `GET /api/orders/:id/status`
- `GET /api/orders/:id/delivery` — exige o cabeçalho `X-Order-Token`.
- `POST /api/abacatepay/webhook`

## Variáveis privadas

- `FROST_ADMIN_TOKEN`: token aleatório e privado do painel, com pelo menos 32 caracteres; tokens menores são recusados pelo backend.
- `ABACATEPAY_API_KEY`: chave de API de teste do AbacatePay (deve começar com `abc_dev_`).
- `ABACATEPAY_WEBHOOK_SECRET`: segredo aleatório do webhook v2, com pelo menos 32 caracteres e igual ao cadastrado no painel AbacatePay.
- `ABACATEPAY_WEBHOOK_URL`: URL pública HTTPS exata `https://frosty-store-7ij7.onrender.com/api/abacatepay/webhook`.
- `ABACATEPAY_ENVIRONMENT`: deve ser `sandbox`; o backend bloqueia chaves de produção e pagamentos reais nesta etapa.
- `DB_PATH`: caminho persistente do arquivo SQLite (no Render, use `/var/data/frost-store.sqlite` com Persistent Disk montado em `/var/data`).
- `DB_BACKUP_DIR` (opcional): diretório local das cópias; padrão `<pasta-do-banco>/backups` (no Render, pode ser `/var/data/backups`).
- `BACKUP_S3_BUCKET`, `BACKUP_S3_REGION`, `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY`: habilitam cópia externa automática para bucket S3 privado. `BACKUP_S3_ENDPOINT` é opcional para provedores compatíveis; `BACKUP_S3_PREFIX` define a pasta/chave inicial.
- `npm run db:verify-backup -- /caminho/backup.sqlite`: verifica integridade SQLite e referências antes de uma restauração.

Para validar uma cópia, execute o comando acima no ambiente com as dependências instaladas. Para restaurar, faça isso em uma janela de manutenção: pare o serviço, guarde uma cópia do banco atual, verifique o backup, substitua o arquivo apontado por `DB_PATH` e só então reinicie. Nunca teste restauração sobre a única cópia do banco ativo.

A conta de vendedor, verificação empresarial e credenciais de produção devem ser tratadas por um responsável adulto. A AbacatePay informa que a verificação para produção exige CNPJ (MEI/ME aceitos). Não contorne verificações de idade ou identidade. Credenciais devem ser configuradas pelo responsável no painel de variáveis privadas da hospedagem; nunca as cole em conversas, HTML, commits ou repositórios.

## Limitações atuais

- Ainda não há recuperação de senha, verificação de e-mail ou login Google.
- As imagens de produtos ficam no SQLite e, portanto, precisam de Persistent Disk no Render; faça backup regular do banco. A imagem é limitada a 1 MB por produto.
- As páginas individuais usam a tela de detalhes da loja com URL `?produto=ID`; ainda não são rotas HTML independentes com SEO próprio.
- O rate limit é por IP e armazenado no SQLite; em uma implantação com várias instâncias independentes, será necessário um limitador compartilhado. O limite não substitui monitoramento nem proteção anti-DDoS do provedor.
- O formulário de avaliações fica nos detalhes do produto e só aparece para clientes autenticados com compra paga elegível.
- Cupons podem ser criados e ativados/desativados no painel; o cliente pode inserir o código no checkout.
- Não existe carteira de dinheiro real. O saldo em reais continua desativado; Frost Points são recompensa promocional e não equivalem a dinheiro. O resgate de pontos reduz o valor do pedido no checkout.
- O backup local é automático. O backup externo S3 só começa após configurar as quatro variáveis obrigatórias no Render (`BACKUP_S3_BUCKET`, `BACKUP_S3_REGION`, `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY`) e testar o acesso ao bucket. Crie um bucket privado, restrinja as permissões da chave a gravar/ler apenas a pasta de backup e habilite versionamento/retenção no provedor. Nunca coloque essas credenciais no GitHub ou no chat.
- O código de pagamento ainda precisa de teste Sandbox completo, incluindo webhook real de teste, evento repetido, assinatura inválida, valor incorreto, timeout de rede e entrega protegida.
- Na primeira inicialização após a troca, pedidos pendentes sem ID de cobrança são cancelados e suas reservas liberadas. Pedidos pendentes que já têm ID de cobrança são preservados para conferência manual; não recebem entrega automática.

## Configuração de Sandbox

Com o Modo Teste ligado no painel AbacatePay, crie uma chave `abc_dev_` com permissão `TRANSPARENT:CREATE`. Crie um webhook v2 para `https://frosty-store-7ij7.onrender.com/api/abacatepay/webhook`, marque `transparent.completed` e defina um secret aleatório de pelo menos 32 caracteres. No Render, configure `ABACATEPAY_ENVIRONMENT=sandbox`, `ABACATEPAY_API_KEY`, `ABACATEPAY_WEBHOOK_SECRET` (o mesmo secret do webhook) e `ABACATEPAY_WEBHOOK_URL`. A API usada é `https://api.abacatepay.com/v2`. O endpoint `/api/health` mostra apenas indicadores booleanos, sem revelar credenciais. O backend recusa configuração incompleta, chave que não seja de teste e notificações fora do Modo Teste.

Para testar, crie uma cobrança de teste e use o endpoint oficial `/transparents/simulate-payment` com o ID da cobrança e a chave `abc_dev_`. O evento `transparent.completed` deve chegar ao webhook. Não marque pedidos como pagos manualmente.

## Antes de produção

- Hospede o backend em serviço Node.js com armazenamento persistente e HTTPS. GitHub Pages, sozinho, não executa Express nem mantém SQLite.
- Configure primeiro credenciais de teste e URL pública de webhook.
- Teste pedido, estoque insuficiente, assinatura inválida, webhook repetido, valor adulterado, pagamento aprovado/rejeitado e entrega protegida.
- Configure o bucket S3 privado e valide a primeira cópia externa; teste a verificação e a restauração em uma cópia separada antes de depender do backup.
- No Render, confirme que existe Persistent Disk montado em `/var/data` e configure `DB_PATH=/var/data/frost-store.sqlite`.
- A entrega automática funciona apenas para códigos digitais cadastrados no estoque privado. Contas de terceiros exigem análise dos termos das plataformas; não anuncie transferências proibidas.
- A configuração de produção permanece desabilitada até os testes e a revisão por um responsável adulto. A AbacatePay informa que a verificação para produção exige CNPJ (MEI/ME aceitos); a conta e essa etapa devem ser tratadas pelo responsável legal/empresarial, sem contornar verificações de idade ou identidade.

## Documentação

- [Pix Checkout API](https://www.abacatepay.com.br/developers/pt/docs/checkout-api-payments/integration-configuration/integrate-pix)
- [Webhooks e assinatura](https://www.abacatepay.com.br/developers/pt/docs/your-integrations/notifications/webhooks)
