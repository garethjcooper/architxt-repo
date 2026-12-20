/**
 * blocks.js — deterministic architectural building-block detection.
 *
 * Pure functions of repo HEAD. Four concordance signals are combined:
 *   1. imports   — driver/ORM/framework/queue package names (per-language tables)
 *   2. schemes   — connection-string schemes in .env* / compose / source literals
 *                   (postgres://, mongodb+srv://, redis://, amqp://, ...)
 *   3. env keys  — DATABASE_URL, POSTGRES_*, REDIS_URL, CACHE_*, ...
 *   4. manifests — compose/k8s service images (postgres:16, redis:7, ...)
 * 1 agreeing signal  -> confidence 'candidate'
 * 2+ agreeing signals -> confidence 'confirmed'
 * Signals never invent a block: a block exists only if ≥1 signal fired.
 */

// ── Classification tables ────────────────────────────────────────────────────
// pkgs: package names across ecosystems (npm / pip / go / crates / maven / nuget / gems)
// schemes: URL/DSN schemes; images: compose/k8s image repo names (prefix match)

const DATASTORES = [
  { name: 'PostgreSQL', kind: 'database',
    pkgs: ['pg', 'pg-pool', 'pg-promise', 'postgres', '@vercel/postgres', 'psycopg', 'psycopg2', 'psycopg2-binary', 'asyncpg', 'pg8000', 'github.com/lib/pq', 'github.com/jackc/pgx/v4', 'github.com/jackc/pgx/v5', 'tokio-postgres', 'Npgsql', 'org.postgresql', 'postgresql'],
    schemes: ['postgres', 'postgresql', 'cockroachdb'],
    images: ['postgres', 'postgis/postgis', 'cockroachdb/cockroach'],
    env: [/^DATABASE_URL$/, /^POSTGRES/, /^PGHOST/, /^PGUSER/] },
  { name: 'MySQL', kind: 'database',
    pkgs: ['mysql', 'mysql2', 'pymysql', 'mysqlclient', 'mysql-connector-java', 'mysql-connector-j', 'go-sql-driver/mysql', 'Pomelo.EntityFrameworkCore.MySql', 'diesel/mysql'],
    schemes: ['mysql', 'mariadb'],
    images: ['mysql', 'mariadb'],
    env: [/^MYSQL/, /^DATABASE_URL$/] },
  { name: 'MongoDB', kind: 'database',
    pkgs: ['mongodb', 'mongoose', 'motor', 'pymongo', 'mongo-java-driver', 'MongoDB.Driver', 'mongodb-driver-sync'],
    schemes: ['mongodb', 'mongodb+srv'],
    images: ['mongo'],
    env: [/^MONGO/, /^MONGODB/] },
  { name: 'Redis', kind: 'cache',
    pkgs: ['redis', 'ioredis', 'aioredis', 'redis-py', 'github.com/redis/go-redis', 'github.com/redis/go-redis/v9', 'Jedis', 'StackExchange.Redis'],
    schemes: ['redis', 'rediss'],
    images: ['redis', 'valkey/valkey'],
    env: [/^REDIS/, /^CACHE/] },
  { name: 'SQLite', kind: 'database',
    pkgs: ['better-sqlite3', 'sql.js', 'better-sqlite3', 'sqlx/sqlite', 'Microsoft.Data.Sqlite', 'diesel/sqlite'],
    schemes: ['sqlite', 'file'],
    images: [],
    env: [] },
  { name: 'SQL Server', kind: 'database',
    pkgs: ['mssql', 'tedious', 'pyodbc', 'Microsoft.Data.SqlClient', 'sqlserver'],
    schemes: ['mssql', 'sqlserver'],
    images: ['mcr.microsoft.com/mssql/server'],
    env: [/^MSSQL/, /^SQLSERVER/] },
  { name: 'Elasticsearch', kind: 'search',
    pkgs: ['@elastic/elasticsearch', 'elasticsearch', 'elasticsearch8', '@nestjs/elasticsearch'],
    schemes: [],
    images: ['elasticsearch', 'docker.elastic.co/elasticsearch/elasticsearch'],
    env: [/^ELASTICSEARCH/, /^ES_URL/] },
  { name: 'DynamoDB', kind: 'database',
    pkgs: ['@aws-sdk/client-dynamodb', '@aws-sdk/lib-dynamodb'],  // NOT bare aws-sdk/boto3 — those mean any AWS service
    schemes: [],
    images: ['amazon/dynamodb-local'],
    env: [/^DYNAMODB/, /^AWS_REGION/] },
  { name: 'Cassandra', kind: 'database',
    pkgs: ['cassandra-driver'],
    schemes: ['cassandra'],
    images: ['cassandra'],
    env: [/^CASSANDRA/] },
  { name: 'Neo4j', kind: 'database',
    pkgs: ['neo4j-driver'],
    schemes: ['neo4j', 'bolt', 'bolt+s'],
    images: ['neo4j'],
    env: [/^NEO4J/] },
  { name: 'ClickHouse', kind: 'database',
    pkgs: ['@clickhouse/client'],
    schemes: ['clickhouse'],
    images: ['clickhouse/clickhouse-server'],
    env: [/^CLICKHOUSE/] },
];

// ORM / query-builder only: real type unknown without config → candidate SQL block.
const ORMS = [
  { name: 'Prisma', pkgs: ['prisma', '@prisma/client'] },
  { name: 'Sequelize', pkgs: ['sequelize'] },
  { name: 'TypeORM', pkgs: ['typeorm'] },
  { name: 'Knex', pkgs: ['knex'] },
  { name: 'SQLAlchemy', pkgs: ['sqlalchemy'] },
  { name: 'Django ORM', pkgs: ['django'] },
  { name: 'SQLx', pkgs: ['sqlx'] },
  { name: 'Diesel', pkgs: ['diesel'] },
  { name: 'Entity Framework', pkgs: ['Microsoft.EntityFrameworkCore'] },
  { name: 'ActiveRecord', pkgs: ['activerecord'] },
  { name: 'GORM', pkgs: ['gorm.io/gorm'] },
];

const QUEUES = [
  { name: 'BullMQ', kind: 'queue', pkgs: ['bullmq', 'bull'], env: [/^QUEUE/, /^BULL/], broker: 'Redis' },
  { name: 'Celery', kind: 'queue', pkgs: ['celery'], env: [/^CELERY/], broker: 'RabbitMQ / Redis' },
  { name: 'RabbitMQ', kind: 'queue', pkgs: ['amqplib', 'amqp.node', 'pika'], schemes: ['amqp', 'amqps'], images: ['rabbitmq'], env: [/^AMQP/, /^RABBITMQ/] },
  { name: 'Kafka', kind: 'queue', pkgs: ['kafkajs', 'kafka-python'], schemes: ['kafka'], images: ['kafka', 'confluentinc/cp-kafka', 'apache/kafka'], env: [/^KAFKA/] },
];

const WEB_FRAMEWORKS = [
  { name: 'Express', pkgs: ['express'] },
  { name: 'Fastify', pkgs: ['fastify'] },
  { name: 'Koa', pkgs: ['koa'] },
  { name: 'Hono', pkgs: ['hono'] },
  { name: 'NestJS', pkgs: ['@nestjs/core', '@nestjs/platform-express'] },
  { name: 'Next.js', pkgs: ['next'] },
  { name: 'FastAPI', pkgs: ['fastapi'] },
  { name: 'Django', pkgs: ['django'] },
  { name: 'Flask', pkgs: ['flask'] },
  { name: 'Starlette', pkgs: ['starlette'] },
  { name: 'Gin', pkgs: ['github.com/gin-gonic/gin'] },
  { name: 'Echo', pkgs: ['github.com/labstack/echo'] },
  { name: 'Fiber', pkgs: ['github.com/gofiber/fiber'] },
  { name: 'Spring Boot', pkgs: ['spring-boot-starter-web', 'org.springframework.boot'] },
  { name: 'ASP.NET Core', pkgs: ['Microsoft.AspNetCore'] },
];

const DAEMONS = [
  { name: 'node-cron scheduler', pkgs: ['node-cron', 'cron'] },
  { name: 'Celery worker', pkgs: ['celery'] },
  { name: 'BullMQ worker', pkgs: ['bullmq'] },
  { name: 'CLI entrypoint', pkgs: [], bin: true },
];

const STORAGE = [
  { name: 'File uploads', pkgs: ['multer', 'busboy', 'formidable'] },
  { name: 'AWS S3', pkgs: ['@aws-sdk/client-s3', '@aws-sdk/s3-request-presigner'], images: ['minio/minio'], env: [/^S3_/, /^AWS_S3/] },
];

const AUTH = [
  { name: 'Passport', pkgs: ['passport', '@nestjs/passport', 'passport-jwt'] },
  { name: 'JWT', pkgs: ['jsonwebtoken', 'jose', 'pyjwt', 'PyJWT'] },
  { name: 'OAuth / OIDC', pkgs: ['next-auth', 'openid-client', 'auth0', '@auth0/nextjs-auth0'], images: ['keycloak/keycloak', 'quay.io/keycloak/keycloak', 'authentik'] },
  { name: 'Password hashing', pkgs: ['bcrypt', 'bcryptjs', 'argon2', 'passlib'] },
];

// Known third-party SaaS vendors: URL host (suffix match) → service name.
const VENDORS = [
  [/\.stripe\.com$|^api\.stripe\.com$/, 'Stripe', ['@stripe/stripe-node', 'stripe']],
  [/\.openai\.com$|^api\.openai\.com$/, 'OpenAI', ['openai']],
  [/anthropic\.com$/, 'Anthropic', ['@anthropic-ai/sdk']],
  [/api\.mistral\.ai$|mistral\.ai$/, 'Mistral AI', ['@mistralai/mistralai', 'mistralai']],
  [/api\.groq\.com$|groq\.com$/, 'Groq', ['groq-sdk']],
  [/\.supabase\.co$/, 'Supabase', ['@supabase/supabase-js', 'supabase']],
  [/connect\.psdb\.cloud$|planetscale/, 'PlanetScale', ['@planetscale/database']],
  [/\.neon\.tech$/, 'Neon', ['@neondatabase/serverless']],
  [/\.upstash\.io$/, 'Upstash', ['@upstash/redis', '@upstash/qstash']],
  [/sendgrid\.com$/, 'SendGrid', ['@sendgrid/mail', 'sendgrid']],
  [/api\.resend\.com$|resend\.com$/, 'Resend', ['resend']],
  [/api\.postmarkapp\.com$|postmark/, 'Postmark', ['postmark']],
  [/mailgun\.org$|mailgun\.net$/, 'Mailgun', ['mailgun.js']],
  [/twilio\.com$/, 'Twilio', ['twilio']],
  [/\.amazonaws\.com$/, 'AWS', ['aws-sdk', 'boto3', '@aws-sdk/']],
  [/s3[.-].*\.amazonaws\.com$|\.s3\.amazonaws\.com$/, 'AWS S3', ['@aws-sdk/client-s3', '@aws-sdk/s3-request-presigner', 'boto3']],
  [/\.azure\.com$|\.azurewebsites\.net$|\.database\.windows\.net$/, 'Azure', ['@azure/', 'azure-']],
  [/\.cloud\.google\.com$|googleapis\.com$/, 'Google Cloud', ['googleapis', '@google-cloud/', 'firebase-admin', 'firebase']],
  [/firebaseio\.com$|\.firebaseapp\.com$/, 'Firebase', ['firebase', 'firebase-admin']],
  [/huggingface\.co$/, 'Hugging Face', ['huggingface', '@huggingface/inference']],
  [/slack\.com$/, 'Slack', ['@slack/web-api']],
  [/api\.github\.com$|^github\.com\/api/, 'GitHub API', ['@octokit/rest', 'octokit']],
  [/api\.notion\.com$|notion\.so$/, 'Notion', ['@notionhq/client']],
  [/api\.linear\.app$|linear\.app$/, 'Linear', ['@linear/sdk']],
  [/api\.airtable\.com$|airtable\.com$/, 'Airtable', ['airtable']],
  [/api\.algolia(net|lia)\.com$|algolia/, 'Algolia', ['algoliasearch', '@algolia/']],
  [/sentry\.io$|\.sentry\.io$/, 'Sentry', ['@sentry/node', '@sentry/nextjs', '@sentry/browser', 'sentry-sdk']],
  [/\.datadoghq\.(com|eu)$|datadoghq\.com$/, 'Datadog', ['dd-trace', 'datadog']],
  [/grafana\.net$|grafana\.com$/, 'Grafana Cloud', ['@grafana/faro'] ],
  [/pinecone\.io$/, 'Pinecone', ['@pinecone-database/pinecone']],
  [/qdrant\.tech$/, 'Qdrant', ['qdrant-client']],
  [/weaviate\.io$/, 'Weaviate', ['weaviate-ts-client', 'weaviate-client']],
  [/api\.replicate\.com$|replicate\.com$/, 'Replicate', ['replicate']],
  [/chroma/, 'Chroma', ['chromadb']],
  [/api\.clerk\.com$|clerk\.com$|\.accounts\.dev$/, 'Clerk', ['@clerk/nextjs', '@clerk/clerk-sdk-node']],
  [/auth0\.com$/, 'Auth0', ['auth0', '@auth0/nextjs-auth0']],
  [/api\.cloudinary\.com$|cloudinary\.com$/, 'Cloudinary', ['cloudinary']],
  [/api\.segment\.io$|segment\.io$/, 'Segment', ['@segment/analytics-node']],
  [/api\.amplitude\.com$|amplitude\.com$/, 'Amplitude', ['@amplitude/']],
  [/api\.posthog\.com$|posthog\.com$/, 'PostHog', ['posthog-js', 'posthog-node']],
  [/api\.mixpanel\.com$|mixpanel\.com$/, 'Mixpanel', ['mixpanel']],
  [/api\.intercom\.io$|intercom\.com$/, 'Intercom', ['intercom-client']],
  [/api\.zendesk\.com$|zendesk\.com$/, 'Zendesk', ['node-zendesk']],
  [/api\.dropbox\.com$|dropbox\.com$/, 'Dropbox', ['dropbox']],
  [/api\.pusher\.com$|pusher/, 'Pusher', ['pusher', 'pusher-js']],
  [/ably/, 'Ably', ['ably']],
  [/vercel\.com$|\.vercel\.app$/, 'Vercel', ['@vercel/', 'vercel']],
  [/workers\.cloudflare\.com$|api\.cloudflare\.com$/, 'Cloudflare Workers', ['wrangler', 'cloudflare']],
  [/gotenberg/, 'Gotenberg', []],
  [/docling/, 'Docling', ['docling']],
  [/meilisearch/, 'Meilisearch', ['meilisearch']],
  [/mongodb\.net$/, 'MongoDB Atlas', []],
];

// Generic hosting-platform suffixes → deployment target block (the app's own
// host is often unknown; these reveal where it runs).
const HOSTING_PLATFORMS = [
  [/\.vercel\.app$/, 'Vercel'],
  [/\.herokuapp\.com$/, 'Heroku'],
  [/\.onrender\.com$/, 'Render'],
  [/\.fly\.dev$/, 'Fly.io'],
  [/\.netlify\.app$/, 'Netlify'],
  [/\.pages\.dev$/, 'Cloudflare Pages'],
  [/\.workers\.dev$/, 'Cloudflare Workers'],
];

const SCHEME_KIND = {
  postgres: 'PostgreSQL', postgresql: 'PostgreSQL', mysql: 'MySQL', mariadb: 'MySQL',
  mongodb: 'MongoDB', 'mongodb+srv': 'MongoDB', redis: 'Redis', rediss: 'Redis',
  mssql: 'SQL Server', sqlserver: 'SQL Server', sqlite: 'SQLite',
  amqp: 'RabbitMQ', amqps: 'RabbitMQ', kafka: 'Kafka', neo4j: 'Neo4j',
  bolt: 'Neo4j', clickhouse: 'ClickHouse', elasticsearch: 'Elasticsearch', s3: 'AWS S3',
};

// ── Helpers ──────────────────────────────────────────────────────────────────

const SCHEME_RE = /\b([a-z][a-z0-9+.-]{1,15}):\/\/[^\s'"`)]+/gi;

/** Extract connection-string schemes from text (env values, compose, source literals). */
export function extractSchemes(text) {
  const out = new Set();
  for (const m of String(text).matchAll(SCHEME_RE)) out.add(m[1].toLowerCase());
  return [...out];
}

function imgMatches(image, entry) {
  const repo = String(image || '').toLowerCase();
  return (entry.images ?? []).some((im) => repo === im || repo.endsWith('/' + im) || repo.includes(im));
}

/**
 * @param input {
 *   externalImports: Array<{from: string, package: string}>,
 *   envKeys: string[],
 *   schemes: string[],
 *   urls: Array<{host: string, evidencePath: string}>,
 *   containers: Array<{name: string, image: string|null, ports: number[], source: string}>,
 *   frameworks: Array<{part: string, tech: string|null}>,
 *   routesByPart: Map<string, number>,
 *   componentOf: (file: string) => string,
 *   listenFiles: Array<{part: string, file: string}>,
 *   componentStats?: Array<{dir: string, name: string|null, tech: string|null, files: number, loc: number}>,
 * }
 * @returns Array<{id, kind, name, confidence, signals: string[], parts: string[], evidence: string[]}>
 */
export function detectBlocks(input) {
  const blocks = new Map(); // key -> block
  const add = (kind, name, signal, part, evidence) => {
    const key = `${kind}:${name.toLowerCase()}`;
    let b = blocks.get(key);
    if (!b) {
      b = { id: `b${blocks.size + 1}`, kind, name, signals: new Set(), parts: new Set(), evidence: new Set(), confidence: kind === 'component' ? 'confirmed' : 'candidate' };
      blocks.set(key, b);
    }
    b.signals.add(signal);
    if (part) b.parts.add(part);
    if (evidence) b.evidence.add(evidence);
    if (b.signals.size >= 2) b.confidence = 'confirmed';
    return b;
  };

  // 0. workspace components are blocks too — a relationship is only valid block→block,
  //    so every component that can appear as an edge endpoint must exist in the table.
  for (const p of input.componentStats ?? []) {
    const signals = ['manifest'];
    const ev = [`${p.files} files, ${p.loc} LOC`];
    if (p.tech) { signals.push('tech'); ev.push(`tech: ${p.tech}`); }
    const b = add('component', p.name ?? p.dir, 'manifest', null, `${p.dir}/ (${p.files} files, ${p.loc} LOC)${p.tech ? ` tech: ${p.tech}` : ''}`);
    b.dir = p.dir;
    b.files = p.files;
    b.loc = p.loc;
    b.tech = p.tech ?? null;
  }

  const pkgIndex = new Map(); // package -> [{from, part}]
  for (const e of input.externalImports ?? []) {
    if (!pkgIndex.has(e.package)) pkgIndex.set(e.package, []);
    pkgIndex.get(e.package).push({ from: e.from, part: input.componentOf(e.from) });
  }
  // Parts column must reference component BLOCK names (manifest name, e.g.
  // server/ -> architxt-backend), not raw dirs — otherwise the Blocks table
  // dangles against its own component rows.
  const compNameByDir = new Map((input.componentStats ?? []).filter((c) => c.dir).map((c) => [c.dir, c.name ?? c.dir]));
  const partName = (dir) => (dir ? compNameByDir.get(dir) ?? dir : null);
  const hasPkg = (p) => pkgIndex.has(p);
  const partsOfPkg = (p) => [...new Set((pkgIndex.get(p) ?? []).map((x) => partName(x.part)).filter(Boolean))];
  const evOfPkg = (p) => (pkgIndex.get(p) ?? [])[0]?.from;

  // 1+2+3: datastores via packages / schemes / env keys
  for (const ds of DATASTORES) {
    let hit = false;
    for (const p of ds.pkgs) if (hasPkg(p)) {
      hit = true;
      add(ds.kind, ds.name, 'import', null, `${p} imported in ${evOfPkg(p)}`);
      for (const part of partsOfPkg(p)) add(ds.kind, ds.name, 'import', part, `${p} in ${part}`);
    }
    for (const s of input.schemes ?? []) {
      if (ds.schemes.includes(s)) { hit = true; add(ds.kind, ds.name, 'conn-string', null, `${s}:// connection string`); }
    }
    for (const k of input.envKeys ?? []) {
      if (ds.env.some((re) => re.test(k))) { hit = true; add(ds.kind, ds.name, 'env-key', null, k); }
    }
    for (const c of input.containers ?? []) {
      if (c.image && imgMatches(c.image, ds)) { hit = true; add(ds.kind, ds.name, 'manifest', null, `image ${c.image} in ${c.source}`); }
    }
    void hit;
  }

  // ORMs → generic SQL database candidate (type unknown without config)
  for (const orm of ORMS) {
    for (const p of orm.pkgs) if (hasPkg(p)) {
      add('database', `SQL via ${orm.name}`, 'import', null, `${p} imported in ${evOfPkg(p)}`);
      for (const part of partsOfPkg(p)) add('database', `SQL via ${orm.name}`, 'import', part, `${p} in ${part}`);
    }
  }

  // queues / brokers
  for (const q of QUEUES) {
    for (const p of q.pkgs) if (hasPkg(p)) {
      add('queue', q.name, 'import', null, `${p} imported in ${evOfPkg(p)}`);
      for (const part of partsOfPkg(p)) add('queue', q.name, 'import', part, `${p} in ${part}`);
    }
    for (const s of input.schemes ?? []) if (q.schemes?.includes(s)) add('queue', q.name, 'conn-string', null, `${s}:// connection string`);
    for (const c of input.containers ?? []) if (c.image && imgMatches(c.image, q)) add('queue', q.name, 'manifest', null, `image ${c.image} in ${c.source}`);
  }

  // web servers: framework dep + route/listen evidence
  for (const wf of WEB_FRAMEWORKS) {
    for (const p of wf.pkgs) if (hasPkg(p)) {
      const parts = partsOfPkg(p);
      const served = parts.filter((part) => (input.routesByPart?.get(part) ?? 0) > 0 || (input.listenFiles ?? []).some((l) => l.part === part));
      const b = add('web-server', wf.name, 'import', parts[0] ?? null, `${p} imported in ${evOfPkg(p)}`);
      for (const part of parts) add('web-server', wf.name, 'import', part, `${p} in ${part}`);
      for (const part of served) add('web-server', wf.name, 'routes', part, `${input.routesByPart.get(part)} routes / listen() in ${part}`);
      if (served.length) b.confidence = 'confirmed';
    }
  }

  // daemons / workers (heuristic — always candidate unless manifest confirms)
  for (const d of DAEMONS) {
    if (!d.pkgs.length) continue;
    for (const p of d.pkgs) if (hasPkg(p)) {
      add('daemon', d.name, 'import', null, `${p} imported in ${evOfPkg(p)}`);
      for (const part of partsOfPkg(p)) add('daemon', d.name, 'import', part, `${p} in ${part}`);
    }
  }

  // storage / auth
  for (const s of STORAGE) {
    for (const p of s.pkgs) if (hasPkg(p)) add('storage', s.name, 'import', null, `${p} imported in ${evOfPkg(p)}`);
    for (const c of input.containers ?? []) if (c.image && imgMatches(c.image, s)) add('storage', s.name, 'manifest', null, `image ${c.image} in ${c.source}`);
  }
  for (const a of AUTH) {
    for (const p of a.pkgs) if (hasPkg(p)) add('auth', a.name, 'import', null, `${p} imported in ${evOfPkg(p)}`);
    for (const c of input.containers ?? []) if (c.image && imgMatches(c.image, a)) add('auth', a.name, 'manifest', null, `image ${c.image} in ${c.source}`);
  }

  // containers from manifests — always confirmed
  for (const c of input.containers ?? []) {
    const b = add('container', c.name, 'manifest', null, `${c.image ?? 'no image'} in ${c.source}${c.ports?.length ? ` ports ${c.ports.join(',')}` : ''}`);
    b.confidence = 'confirmed';
    b.image = c.image ?? null;
    b.ports = c.ports ?? [];
    b.serviceName = c.serviceName ?? null;
  }

  // external SaaS vendors via consumed URL hosts (+ SDK concordance)
  const sdkSet = new Set(input.externalImports?.map((e) => e.package) ?? []);
  for (const u of input.urls ?? []) {
    const host = String(u.host).toLowerCase();
    for (const [re, name, sdks] of VENDORS) {
      if (!re.test(host)) continue;
      const sdkHit = sdks.find((s) => sdkSet.has(s));
      add('external-service', name, 'url', null, `${host} in ${u.evidencePath}`);
      if (sdkHit) add('external-service', name, 'import', null, `${sdkHit} SDK imported`);
    }
    // generic hosting platform suffix → deployment target (external-service)
    for (const [re, name] of HOSTING_PLATFORMS) {
      if (re.test(host)) add('external-service', `Hosted on ${name}`, 'url', null, `${host} in ${u.evidencePath}`);
    }
  }

  const out = [...blocks.values()].map((b) => ({
    ...b,
    signals: [...b.signals].sort(),
    parts: [...b.parts].sort(),
    evidence: [...b.evidence].sort(),
  }));
  const kindOrder = ['component', 'web-server', 'daemon', 'container', 'database', 'cache', 'queue', 'storage', 'search', 'auth', 'external-service'];
  out.sort((a, b) => kindOrder.indexOf(a.kind) - kindOrder.indexOf(b.kind) || a.name.localeCompare(b.name));
  return out;
}

/** Rename cache-kind Redis to database when no cache-ish signal exists (pure datastore use). */
export function normalizeKinds(blocks, envKeys) {
  const cacheish = (envKeys ?? []).some((k) => /^(CACHE|QUEUE|BULL|REDIS_URL)/.test(k));
  return blocks.map((b) => (b.kind === 'cache' && b.name === 'Redis' && !cacheish && !b.signals.includes('conn-string') ? { ...b, kind: 'database' } : b));
}

/**
 * Drop edges whose either endpoint is not in the final (post-normalization)
 * block list — relationships are strictly block→block. resolveBlockId matches
 * by name+kind, so a kind change (cache→database) would otherwise strand
 * edges pointing at a block that no longer exists.
 */
export function filterOrphanEdges(edges, blocks) {
  const names = new Set(blocks.map((b) => b.name));
  return edges.filter((e) => names.has(e.to) && names.has(e.from));
}

/**
 * Single referential-integrity pass over the final result. Every label that
 * names a block — edge endpoints, block Parts, route components — is resolved
 * through the block registry (by exact name, else case-insensitive, else first
 * component block whose dir matches). Anything unresolvable is dropped from
 * Parts / routes and the edge is removed. After this, NO reference in the
 * output can dangle, regardless of which upstream site produced the label.
 */
export function enforceReferentialIntegrity({ blocks, edges, routes }) {
  const byName = new Map(blocks.map((b) => [b.name, b]));
  const byLower = new Map(blocks.map((b) => [b.name.toLowerCase(), b]));
  const compByDir = new Map(blocks.filter((b) => b.kind === 'component' && b.dir).map((b) => [b.dir, b.name]));
  const resolve = (label) => {
    if (!label) return null;
    if (byName.has(label)) return label;
    const lower = byLower.get(String(label).toLowerCase());
    if (lower) return lower.name;
    const viaDir = compByDir.get(label);
    if (viaDir) return viaDir;
    return null;
  };
  const nameSet = new Set(blocks.map((b) => b.name));
  const cleanBlocks = blocks.map((b) => ({ ...b, parts: [...new Set((b.parts ?? []).map(resolve).filter((n) => n && nameSet.has(n)))] }));
  const cleanEdges = (edges ?? [])
    .map((e) => ({ ...e, from: resolve(e.from), to: resolve(e.to) }))
    .filter((e) => e.from && e.to && nameSet.has(e.from) && nameSet.has(e.to));
  const cleanRoutes = (routes ?? [])
    .map((r) => ({ ...r, component: resolve(r.component) }))
    .filter((r) => !r.component || nameSet.has(r.component));
  return { blocks: cleanBlocks, edges: cleanEdges, routes: cleanRoutes };
}

/** package name -> block key, for edge derivation. Later tables win on collision. */
export function buildPackageIndex() {
  const map = new Map();
  const put = (pkgs, key) => { for (const p of pkgs ?? []) map.set(p, key); };
  for (const ds of DATASTORES) put(ds.pkgs, `datastore:${ds.name}`);
  for (const q of QUEUES) put(q.pkgs, `queue:${q.name}`);
  for (const w of WEB_FRAMEWORKS) put(w.pkgs, `web:${w.name}`);
  for (const s of STORAGE) put(s.pkgs, `storage:${s.name}`);
  for (const a of AUTH) put(a.pkgs, `auth:${a.name}`);
  for (const o of ORMS) put(o.pkgs, `orm:${o.name}`);
  return map;
}

/** url host -> block key (first matching vendor regex wins). */
export function buildHostIndex() {
  const map = new Map();
  for (const [re, name] of VENDORS) map.set(re, `vendor:${name}`);
  for (const [re, name] of HOSTING_PLATFORMS) map.set(re, `vendor:Hosted on ${name}`);
  return map;
}

/** Resolve a package name or url host to a detected block id. */
export function resolveBlockId(packageOrHost, blocks, pkgIndex, hostIndex) {
  const isHost = packageOrHost.includes('.');
  if (!isHost) {
    const key = pkgIndex.get(packageOrHost);
    if (!key) return null;
    const [kindPrefix, name] = key.split(/:(.+)/);
    const b = blocks.find((x) => x.name.toLowerCase() === name.toLowerCase() && (kindPrefix === 'datastore' ? ['database', 'cache', 'search'].includes(x.kind) : kindPrefix === 'orm' ? x.kind === 'database' : x.kind === ({ queue: 'queue', web: 'web-server', storage: 'storage', auth: 'auth' }[kindPrefix] ?? x.kind)));
    return b?.id ?? null;
  }
  const host = packageOrHost.toLowerCase();
  for (const [re, key] of hostIndex) {
    if (re.test(host)) {
      const name = key.split(/:(.+)/)[1];
      return blocks.find((x) => x.kind === 'external-service' && x.name === name)?.id ?? null;
    }
  }
  return null;
}
