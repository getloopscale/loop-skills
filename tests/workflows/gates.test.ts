/**
 * Invariantes dos gates — a política que o actionlint não vê.
 *
 * Cada teste aqui corresponde a um defeito real documentado no loopmem ou no blueprint
 * do M10. Nenhum é preferência de estilo.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const ROOT = process.cwd();
const wf = (name: string): string => join(ROOT, '.github/workflows', name);
const readRaw = (name: string): string => readFileSync(wf(name), 'utf8');
// `on:` é YAML 1.1 truthy — o parser devolve a chave `true`. Normalizamos aqui.
const readDoc = (name: string): Record<string, any> => parse(readRaw(name)) as Record<string, any>;
const triggers = (doc: Record<string, any>): Record<string, unknown> =>
  (doc['on'] ?? doc[true as unknown as string] ?? {}) as Record<string, unknown>;

describe('ci.yml — gate rápido', () => {
  it('roda Build ANTES de Lint', () => {
    // DEFEITO QUE ISTO PREVINE (loopmem ci.yml:82-95, run 30306550640): lint antes do
    // build acusou 14 erros `no-unsafe-*` em código intocado. As regras são TYPE-AWARE e,
    // sem `dist/`, imports entre pacotes do workspace resolvem para `any`.
    const steps = (readDoc('ci.yml').jobs.static.steps as { name?: string }[]).map((s) => s.name ?? '');
    const build = steps.findIndex((n) => /^build$/i.test(n));
    const lint = steps.findIndex((n) => /^lint$/i.test(n));

    expect(build, 'step Build não encontrado').toBeGreaterThanOrEqual(0);
    expect(lint, 'step Lint não encontrado').toBeGreaterThanOrEqual(0);
    expect(build, 'Build tem de vir antes de Lint').toBeLessThan(lint);
  });

  it('exercita os quatro gates sem banco: build, lint, typecheck, test', () => {
    const runs = (readDoc('ci.yml').jobs.static.steps as { run?: string }[])
      .map((s) => s.run ?? '')
      .join('\n');

    for (const gate of ['build', 'lint', 'typecheck', 'test']) {
      expect(runs, `gate ausente: ${gate}`).toMatch(new RegExp(`pnpm[^\\n]*\\b${gate}\\b`));
    }
  });

  it('é invocável como reusable (publish.yml depende disso)', () => {
    expect(triggers(readDoc('ci.yml'))).toHaveProperty('workflow_call');
  });
});

describe('security-sast.yml — escopo do scan', () => {
  it('o scan de segredos cobre a RAIZ, não apenas packages/', () => {
    // loopmem: "gate cuja justificativa não corresponde ao que ele faz é pior que gate
    // ausente" — o scan lia só /src/packages enquanto dizia cobrir prosa.
    const raw = readRaw('security-sast.yml');
    const gitleaks = raw.split('\n').filter((l) => l.includes('gitleaks') || l.includes('dir /src'));
    expect(gitleaks.join('\n')).toMatch(/dir\s+\/src(\s|$)/);
    expect(gitleaks.join('\n'), 'scan restrito a packages/').not.toMatch(/\/src\/packages/);
  });

  // getloopscale/loop-skills#190: the forge reported "leaks found: 15" for months and the log
  // never said which, so nobody could tell a real secret from noise. A red gate has to name each
  // finding (rule and file), and the value must stay out of the log.
  // #190, the cause: pnpm 11 on the forge writes its store inside the workspace
  // (`.pnpm-store/v11/files/...`), and the scan of `/src` read third-party package files there as
  // 15 leaks. The store is excluded like node_modules; our own files are not.
  it('the secret scan skips the pnpm store and still reads our sources', () => {
    const toml = readFileSync(join(ROOT, '.gitleaks.toml'), 'utf8');
    const block = toml.slice(toml.indexOf('paths = ['), toml.indexOf(']', toml.indexOf('paths = [')));
    const paths = [...block.matchAll(/'''(.+?)'''/g)].map((m) => new RegExp(m[1]!));
    const skipped = (file: string): boolean => paths.some((re) => re.test(file));
    expect(skipped('/src/.pnpm-store/v11/files/6c/f09c99e9f50cd319')).toBe(true);
    expect(skipped('/src/packages/mcp/src/bin.ts')).toBe(false);
    expect(skipped('/src/README.md')).toBe(false);
  });

  it('the secret scan names each finding in the log without printing the value', () => {
    const raw = readRaw('security-sast.yml');
    const command = raw.slice(raw.indexOf('dir /src'), raw.indexOf('\n', raw.indexOf('dir /src')));
    expect(command).toMatch(/\s--redact(\s|$)/);
    expect(command).toMatch(/\s(-v|--verbose)(\s|$)/);
  });

  it('nenhum job usa `container:` (deixaria arquivos root-owned no workspace)', () => {
    const jobs = Object.entries(readDoc('security-sast.yml').jobs as Record<string, { container?: unknown }>);
    const offenders = jobs.filter(([, j]) => j.container !== undefined).map(([n]) => n);
    expect(offenders, `jobs com container:: ${offenders.join(', ')}`).toEqual([]);
  });
});

describe('publish.yml — gates encadeados', () => {
  it('invoca o ci.yml como job, em vez de confiar que rodou antes', () => {
    const jobs = Object.values(readDoc('publish.yml').jobs as Record<string, { uses?: string }>);
    expect(jobs.some((j) => j.uses === './.github/workflows/ci.yml')).toBe(true);
  });

  it('NUNCA dispara em pull_request', () => {
    // O reusable de build SEMPRE dá push da imagem — não há modo build-only. Rodar em PR
    // publicaria artefato de código não mergeado.
    expect(triggers(readDoc('publish.yml'))).not.toHaveProperty('pull_request');
  });

  it('a identidade do cosign referencia ESTE repositório', () => {
    // Guard de confused-deputy: a identidade keyless deriva de repo + path do workflow.
    // Apontar para outro repo faz a verificação ACEITAR assinatura produzida por outro
    // workflow — pior que não verificar.
    // A CÓPIA LOCAL DE `build-publish.yml` FOI REMOVIDA (dívida de vendorização paga em
    // 97b378b): `publish.yml` passou a invocar o workflow central do engine. A verificação
    // de identidade keyless vive LÁ e não é alcançável daqui — dizer isso é mais honesto
    // que reescrever a asserção sobre um arquivo que não existe mais.
    //
    // O que ESTE repositório ainda controla, e é o que passa a ser afirmado: o workflow
    // central é fixado por SHA IMUTÁVEL. Com um ref mutável (`@develop`, `@v1`) as
    // invariantes de lá poderiam mudar debaixo deste repo sem um único diff aqui — e a
    // verificação de assinatura é exatamente onde essa mudança silenciosa seria pior.
    //
    // The central workflow is getloopscale/loop-runtime's, as for every sibling service. The
    // image is built on the company forge, which serves that repository and publishes to its
    // own registry, where staging pulls from; getloopscale/.github does not exist there.
    const central = /uses:\s+getloopscale\/loop-runtime\/\.github\/workflows\/build-publish\.yml@(\S+)/.exec(
      readRaw('publish.yml'),
    );
    expect(central, 'publish.yml must call build-publish from getloopscale/loop-runtime').not.toBeNull();
    expect(
      central![1],
      'o workflow central tem de ser fixado por SHA de 40 caracteres, não por ref mutável',
    ).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe('Dockerfile — coerência com o CI', () => {
  it('o major do Node casa o do ci.yml', () => {
    // Testar num major diferente do que se publica é como um worker morto chegar ao host
    // de dev com a esteira verde.
    const dockerfile = readFileSync(join(ROOT, 'Dockerfile'), 'utf8');
    const fromMajor = /FROM\s+node:(\d+)/.exec(dockerfile);
    expect(fromMajor, 'FROM node:<major> não encontrado').not.toBeNull();

    const setupNode = (readDoc('ci.yml').jobs.static.steps as { with?: { 'node-version'?: number | string } }[])
      .map((s) => s.with?.['node-version'])
      .find((v) => v !== undefined);
    expect(setupNode, 'node-version não declarado no ci.yml').toBeDefined();
    expect(String(setupNode)).toBe(fromMajor![1]);
  });
});

describe('o publish não pode liberar imagem sobre integração não verificada', () => {
  it('o job `image` depende do gate de INTEGRAÇÃO, não só do gate sem banco', () => {
    // Medido em 2026-08-01: `image` dependia apenas de `gate-ci`, que roda
    // build+lint+typecheck+test SEM BANCO. Some com o outro defeito da mesma data — a suíte
    // de integração pulava 240 testes em silêncio e saía 0 — e o resultado é um gate que,
    // por construção, NÃO CONSEGUE reprovar regressão de integração. O reconciliador leva a
    // imagem ao app-dev a cada ~5 min.
    //
    // Fazer o script de teste falhar alto era necessário e não suficiente: enquanto o publish
    // não roda integração, publicar sobre integração quebrada continua possível. A forma
    // correta é a do looptrace, cujo `image` declara os gates todos em `needs` — e cujo gate
    // de contrato reprovou um publish de verdade em 2026-08-01 18:11, com `image: skipped`.
    const publish = readFileSync(wf('publish.yml'), 'utf8');
    const doc = parse(publish) as { jobs: Record<string, { needs?: string[] | string }> };
    const needs = doc.jobs['image']?.needs ?? [];
    const lista = Array.isArray(needs) ? needs : [needs];

    expect(lista, 'o gate sem banco continua exigido').toContain('gate-ci');
    expect(lista, 'e o de integração também — senão o portão não mede o que quebra').toContain(
      'gate-integration',
    );
  });

  it('o gate de integração RODA — não herda o `skipped` do guard de release', () => {
    // Medido no run 30712454039: `gate-integration: skipped`. O `needs` estava lá e o teste
    // anterior passava, mas o job NÃO RODOU — `guard-release-on-main` só roda em tag, e um
    // job cujo `needs` foi pulado é pulado junto, salvo `if: always()`.
    //
    // O `gate-ci` tem essa condição desde sempre; eu copiei o `needs` e não o `if`. A correção
    // PARECIA feita: teste verde, dependência declarada, e o portão sem rodar — exatamente o
    // formato de falha que este item existe para fechar.
    const doc = parse(readFileSync(wf('publish.yml'), 'utf8')) as {
      jobs: Record<string, { if?: string }>;
    };
    const cond = doc.jobs['gate-integration']?.if ?? '';
    expect(cond, 'sem `always()` o gate herda o skip do guard e nunca roda').toContain('always()');
    expect(cond, 'e precisa aceitar o guard pulado, que é o caso normal fora de tag').toContain(
      "'skipped'",
    );
  });

  it('o gate de integração do publish roda a suíte de verdade, com banco', () => {
    const integration = readFileSync(wf('integration.yml'), 'utf8');
    expect(integration, 'precisa ser chamável pelo publish').toContain('workflow_call');
    expect(integration, 'e precisa de um Postgres — sem ele a suíte pula tudo').toMatch(/postgres/i);
  });
});

describe('a condição do `image` precisa VETAR por cada gate, não só declarar `needs`', () => {
  it('exige `result == success` de TODOS os gates que declara em `needs`', () => {
    // O DEFEITO, e é a terceira vez que a mesma classe aparece nesta correção: com
    // `always()` o `needs` PARA DE VETAR. O job roda mesmo com dependência falha, e o único
    // veto passa a ser o `result` checado explicitamente na condição. Eu declarei
    // `needs: [gate-ci, gate-integration]` e checava só o `gate-ci` — então o gate de
    // integração existia no grafo, aparecia verde no run, e NÃO impedia a imagem de subir
    // com a integração vermelha.
    //
    // `always()` é necessário aqui por outra razão (o guard de release é `skipped` fora de
    // tag, e o skip se propaga pela cadeia). O preço de usá-lo é este: cada gate precisa ser
    // vetado à mão. Este teste é o que impede a próxima adição de `needs` de esquecer.
    const doc = parse(readFileSync(wf('publish.yml'), 'utf8')) as {
      jobs: Record<string, { needs?: string[] | string; if?: string }>;
    };
    const image = doc.jobs['image'];
    const needs = Array.isArray(image?.needs) ? image.needs : image?.needs !== undefined ? [image.needs] : [];
    const cond = image?.if ?? '';

    expect(needs.length, 'o job declara gates').toBeGreaterThan(0);
    if (cond.includes('always()')) {
      for (const gate of needs) {
        expect(cond, `\`${gate}\` está em needs mas a condição não o veta`).toContain(
          `needs.${gate}.result == 'success'`,
        );
      }
    }
  });
});


describe('o artefato publicado é EXECUTADO antes de a tag mover', () => {
  // DEFEITO QUE ISTO PREVINE (2026-08-02, 27h de indisponibilidade em dev, issue #122):
  // `packages/api/src/server/handlers/skills.ts` importava `yazl`, declarado em
  // `devDependencies`. No monorepo resolvia por hoisting, através do `packages/cli`, que o
  // declara em `dependencies`. O estágio `production-deps` do Dockerfile roda
  // `pnpm install --prod`: as devDependencies somem, o symlink nunca é criado, e o processo
  // morre no boot com ERR_MODULE_NOT_FOUND — com o pacote FISICAMENTE presente na imagem, em
  // `/app/node_modules/.pnpm/yazl@3.3.1`.
  //
  // Build, lint, typecheck e a suíte inteira passaram: todos rodam na árvore de
  // desenvolvimento, onde a devDependency existe. O pipeline publicava um artefato que nunca
  // tinha sido executado, e o Trivy só examina conteúdo — não levanta o processo.

  it('o smoke-antes-do-push é responsabilidade do workflow central, e o pin é o que garante', () => {
    // ESTE TESTE MUDOU DE SUJEITO, e a mudança é honesta. Ele afirmava a ordem
    // smoke-antes-do-push lendo a cópia local de `build-publish.yml`; a cópia foi removida
    // em 97b378b (dívida de vendorização) e o passo agora roda no workflow central do
    // engine. Reescrevê-lo para ler outro arquivo qualquer seria fingir cobertura.
    //
    // O que sobra sob controle deste repositório é o PIN — e ele não é detalhe: enquanto o
    // SHA não muda, o conteúdo do gate central não muda. Trocar o pin é um diff visível
    // aqui, revisável aqui.
    const raw = readRaw('publish.yml');
    expect(existsSync(wf('build-publish.yml')), 'a cópia local voltou — a dívida de vendorização foi reintroduzida').toBe(false);
    expect(raw, 'the image job must come from the central workflow').toContain(
      'getloopscale/loop-runtime/.github/workflows/build-publish.yml@',
    );
  });

  it('passes the forge registry credentials, so the forge can publish the image', () => {
    // The reusable publishes to the company forge when the organization variable FORGE_HOST is
    // set, and needs these two to log in to its registry; without them the push is refused.
    const raw = readRaw('publish.yml');
    expect(raw).toContain('FORGE_USERNAME: ${{ secrets.FORGE_USERNAME }}');
    expect(raw).toContain('FORGE_TOKEN: ${{ secrets.FORGE_TOKEN }}');
  });

  it('passes the provenance GET /v1/version reports, naming a branch build after its commit', () => {
    const raw = readRaw('publish.yml');
    expect(raw).toContain(
      "LOOPSKILLS_VERSION=${{ github.ref_type == 'tag' && github.ref_name || format('develop-{0}', github.sha) }}",
    );
    expect(raw).toContain('LOOPSKILLS_GIT_SHA=${{ github.sha }}');
    expect(raw).toContain('LOOPSKILLS_BUILD_TIME=');
  });

  it.each(['LOOPSKILLS_VERSION', 'LOOPSKILLS_GIT_SHA', 'LOOPSKILLS_BUILD_TIME'])(
    'the image runtime stage sets %s from the build arg of the same name',
    (name) => {
      // Without these every image answers `dev`, and loop-console shows loopskills with no provenance.
      const runtime = readFileSync(join(ROOT, 'Dockerfile'), 'utf8').split(/^FROM\s/mu).at(-1) ?? '';
      expect(runtime).toMatch(new RegExp(`^ARG ${name}=`, 'mu'));
      expect(runtime).toMatch(new RegExp(`\\b${name}=\\$\\{${name}\\}`, 'u'));
    },
  );
});

describe('publish.yml — the integration gate receives what it needs', () => {
  it('passes OPENAI_API_KEY to the reusable integration workflow, which declares it', () => {
    // getloopscale/loop-skills#197: the real-embedder latency gate fails loudly without
    // OPENAI_API_KEY, on purpose. A reusable workflow sees only the secrets its caller passes,
    // so the PR run (which has the key) passed and the develop publish (which called the same
    // file through workflow_call) failed on every push, holding the image back.
    const caller = readDoc('publish.yml').jobs['gate-integration'];
    expect(caller.secrets, 'gate-integration passes no secrets').toBeTypeOf('object');
    expect(caller.secrets.OPENAI_API_KEY).toBe('${{ secrets.OPENAI_API_KEY }}');

    const declared = (triggers(readDoc('integration.yml')).workflow_call ?? {}) as {
      secrets?: Record<string, { required?: boolean }>;
    };
    expect(declared.secrets?.OPENAI_API_KEY?.required, 'integration.yml must require the key it reads').toBe(true);
  });
});
