#!/usr/bin/env node
import { readFileSync } from 'node:fs';

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { createHttpRegistry } from './http-registry.js';
import { createSkillsMcpServer } from './server.js';
import { connectStreamableHttp } from './transports/streamable-http.js';

/** Porta padrão do MCP do loopskills — irmã da REST :18087. */
const DEFAULT_HTTP_PORT = 18097;
const DEFAULT_HTTP_HOST = '127.0.0.1';

const USAGE = `Usage: loopskills-mcp [--transport stdio|streamable-http] [options]

Serves skill discovery to an agent over MCP.

  --transport stdio            (default) the agent launches this process and talks over stdin and
                               stdout. Needs LOOPSKILLS_REGISTRY and LOOPSKILLS_AUTH.
  --transport streamable-http  listens for the gateway, which sends each tenant's key as
                               Authorization: Bearer. Needs LOOPSKILLS_REGISTRY only.
  --host HOST                  address to listen on (streamable-http, default ${DEFAULT_HTTP_HOST})
  --port PORT                  port to listen on (streamable-http, default ${String(DEFAULT_HTTP_PORT)})
  --tls-cert FILE --tls-key FILE
                               serve HTTPS (streamable-http); give both or neither
  -h, --help                   print this text and exit

Environment:
  LOOPSKILLS_REGISTRY  base URL of the loopskills registry API
  LOOPSKILLS_AUTH      the credential for the registry (stdio). It is read from the environment,
                       never from an argument, so it does not show up in ps or shell history.
`;

const readFlag = (argv: readonly string[], name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
};

/**
 * O executável do servidor de descoberta (M25).
 *
 * DOIS TRANSPORTES, e nenhum substitui o outro.
 *
 * `--transport stdio` (padrão) é como um agente hospeda um servidor MCP **local**: ele lança
 * o processo e fala pelos descritores padrão, herdando o isolamento do processo que o lançou.
 * A credencial é única e vem do ambiente.
 *
 * `--transport streamable-http` é o modo **frontado pelo gateway** (`loopmcp`, que
 * roteia `/mcp/*`). Ali a credencial NÃO vem do ambiente: o gateway cunha uma chave por
 * inquilino e a injeta como `Authorization: Bearer`, e o ouvinte liga um registry por sessão
 * a partir dela. Por isso `LOOPSKILLS_AUTH` é exigido só no stdio — no HTTP ele seria pior que
 * inútil: fixaria todas as sessões num inquilino só.
 *
 * A CREDENCIAL VEM DO AMBIENTE, NUNCA DE ARGUMENTO. Linha de comando aparece em `ps`, em
 * histórico de shell e em log de supervisor; variável de ambiente não. E é ela que fixa o
 * cliente: o agente não tem como influenciá-lo, porque não é parâmetro de ferramenta alguma.
 *
 * FAIL-CLOSED no boot. Sem `LOOPSKILLS_REGISTRY` ou sem `LOOPSKILLS_AUTH` o processo sai com
 * código 2 e diz o que falta. Subir sem credencial daria um servidor que responde a tudo com
 * erro de autenticação — e o operador levaria muito mais tempo para descobrir por quê.
 */
async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  // Before any boot check: --help must work on a machine with nothing configured.
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE);
    return;
  }
  const transporte = readFlag(argv, '--transport') ?? 'stdio';
  if (transporte !== 'stdio' && transporte !== 'streamable-http') {
    process.stderr.write(`loopskills mcp: --transport accepts 'stdio' or 'streamable-http', got '${transporte}'\n`);
    process.exit(2);
    return;
  }

  const baseUrl = (process.env['LOOPSKILLS_REGISTRY'] ?? '').trim();

  if (transporte === 'streamable-http') {
    if (baseUrl === '') {
      process.stderr.write('loopskills mcp: LOOPSKILLS_REGISTRY is required — without it the registry points nowhere.\n');
      process.exit(2);
      return;
    }
    const host = readFlag(argv, '--host') ?? DEFAULT_HTTP_HOST;
    const port = Number(readFlag(argv, '--port') ?? DEFAULT_HTTP_PORT);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      process.stderr.write(`loopskills mcp: invalid --port: '${String(readFlag(argv, '--port'))}'\n`);
      process.exit(2);
      return;
    }
    const certPath = readFlag(argv, '--tls-cert');
    const keyPath = readFlag(argv, '--tls-key');
    // Os dois juntos ou nenhum: só o certificado não sobe TLS, e aceitar a metade daria um
    // ouvinte em texto claro com aparência de configurado.
    if ((certPath === undefined) !== (keyPath === undefined)) {
      process.stderr.write('loopskills mcp: --tls-cert and --tls-key come together or not at all.\n');
      process.exit(2);
      return;
    }
    const tls =
      certPath !== undefined && keyPath !== undefined
        ? { cert: readFileSync(certPath, 'utf8'), key: readFileSync(keyPath, 'utf8') }
        : undefined;

    const handle = await connectStreamableHttp({ host, port, baseUrl, ...(tls !== undefined ? { tls } : {}) });
    process.stderr.write(
      `loopskills mcp: listening on ${tls !== undefined ? 'https' : 'http'}://${host}:${String(handle.port)} -> ${baseUrl}\n`,
    );
    return;
  }

  const auth = (process.env['LOOPSKILLS_AUTH'] ?? '').trim();

  if (baseUrl === '' || auth === '') {
    const missing = [baseUrl === '' ? 'LOOPSKILLS_REGISTRY' : '', auth === '' ? 'LOOPSKILLS_AUTH' : '']
      .filter((v) => v !== '')
      .join(' and ');
    process.stderr.write(
      `loopskills mcp: ${missing} is required — the server will not start without knowing which registry ` +
        `to talk to and with which credential. The credential comes from the ENVIRONMENT, never from a ` +
        `command-line argument.\n`,
    );
    process.exit(2);
    return;
  }

  const server = createSkillsMcpServer({ registry: createHttpRegistry({ baseUrl, auth }) });
  await server.connect(new StdioServerTransport());

  // NADA em stdout além do protocolo. Um `console.log` aqui corromperia o fluxo JSON-RPC e o
  // agente veria uma falha de parse sem relação aparente com a causa.
  process.stderr.write(`loopskills mcp: connected to ${baseUrl}\n`);
}

main().catch((err: unknown) => {
  process.stderr.write(`loopskills mcp: failed to start: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
