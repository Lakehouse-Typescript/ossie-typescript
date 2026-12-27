import { decode } from './codec.js';
import { assertModel, validateModel } from './validation.js';
import { OssieError, VERSION, type SemanticModel } from './types.js';

export const MEDIA_TYPE = 'application/vnd.ossie+json';
const media = MEDIA_TYPE + '; version="0.3"';
const entity = 'Ossie-Entity-Version';
const modelName = /^[A-Za-z0-9_-]+$/;
export interface ServerConfig {
  api_versions: string[];
  spec_versions: string[];
  media_types: string[];
  features?: string[];
}
export interface ModelSummary {
  name: string;
  version: string;
  description?: string;
  entity_version: string;
  updated_at?: string;
}
export interface ModelPage {
  models: ModelSummary[];
  next_page_token?: string | null;
}
export interface ListOptions {
  pageSize?: number;
  pageToken?: string;
  nameContains?: string;
}
export interface Revision {
  entityVersion: string;
  etag: string;
}
export interface ModelResponse extends Revision {
  model: SemanticModel;
}
export interface Finding {
  code: string;
  message: string;
  path?: string;
}
export interface ValidationResponse {
  valid: boolean;
  errors: Finding[];
  warnings: Finding[];
}
export interface Problem {
  title: string;
  status: number;
  detail?: string;
  errors?: Finding[];
}
export class CatalogError extends Error {
  override name = 'CatalogError';
  constructor(
    readonly status: number,
    readonly problem: Problem,
  ) {
    super(problem.detail ?? problem.title);
  }
}

export interface ClientOptions {
  fetch?: (request: Request) => Promise<Response>;
  token?: string | (() => string | Promise<string>);
  signal?: AbortSignal;
}
function pathOf(name: string) {
  if (!modelName.test(name))
    throw new OssieError('E_NAME', 'Use letters, digits, underscores or hyphens for a catalog name');
  return '/v1/models/' + name;
}
function revision(r: Response): Revision {
  const entityVersion = r.headers.get(entity),
    etag = r.headers.get('ETag');
  if (!entityVersion || !etag) throw new OssieError('E_PROTOCOL', 'Expected entity version and ETag');
  return { entityVersion, etag };
}
async function modelResponse(r: Response): Promise<ModelResponse> {
  const doc: unknown = await r.json();
  assertModel(doc);
  return { ...revision(r), model: doc };
}
export class OssieClient {
  readonly baseUrl: string;
  constructor(
    baseUrl: string,
    private readonly options: ClientOptions = {},
  ) {
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.search || url.hash)
      throw new OssieError('E_URL', 'Expected an HTTP catalog base URL');
    this.baseUrl = url.href.replace(/\/+$/, '');
  }
  private async request(path: string, method = 'GET', body?: unknown, extra: Record<string, string> = {}) {
    const model =
      method !== 'DELETE' && (path.startsWith('/v1/models/') || (path === '/v1/models' && method === 'POST'));
    const headers = new Headers({ Accept: model ? media : 'application/json', ...extra });
    const token = this.options.token;
    if (token)
      headers.set('Authorization', 'Bearer ' + (typeof token === 'function' ? await token() : token));
    if (body !== undefined) headers.set('Content-Type', media);
    const request = new Request(this.baseUrl + path, {
      method,
      headers,
      redirect: 'error',
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(this.options.signal ? { signal: this.options.signal } : {}),
    });
    const r = await (this.options.fetch ?? fetch)(request);
    if (!r.ok && !(r.status === 304 && ['HEAD', 'GET'].includes(method) && model)) {
      const details = (await r.json().catch(() => null)) as Problem | null;
      throw new CatalogError(
        r.status,
        details ?? { status: r.status, title: r.statusText || 'Catalog request failed' },
      );
    }
    return r;
  }
  async getConfig(): Promise<ServerConfig> {
    return (await this.request('/config')).json();
  }
  async listModels(options: ListOptions = {}): Promise<ModelPage> {
    const q = new URLSearchParams();
    if (options.nameContains !== undefined) q.set('name_contains', options.nameContains);
    if (options.pageToken !== undefined) q.set('page_token', options.pageToken);
    if (options.pageSize !== undefined) q.set('page_size', String(options.pageSize));
    return (await this.request('/v1/models?' + q)).json();
  }
  async *models(options: ListOptions = {}): AsyncGenerator<ModelSummary> {
    const seen = new Set<string>();
    let pageToken = options.pageToken;
    do {
      const page = await this.listModels({ ...options, ...(pageToken ? { pageToken } : {}) });
      yield* page.models;
      pageToken = page.next_page_token ?? undefined;
      if (pageToken && seen.has(pageToken)) throw new OssieError('E_PROTOCOL', 'Repeated page token');
      if (pageToken) seen.add(pageToken);
    } while (pageToken);
  }
  async validateModel(document: unknown): Promise<ValidationResponse> {
    return (await this.request('/v1/validate', 'POST', document)).json();
  }
  async createModel(model: SemanticModel) {
    return modelResponse(await this.request('/v1/models', 'POST', model));
  }
  async getModel(name: string): Promise<ModelResponse>;
  async getModel(name: string, ifNoneMatch: string): Promise<ModelResponse | null>;
  async getModel(name: string, ifNoneMatch?: string) {
    const r = await this.request(
      pathOf(name),
      'GET',
      undefined,
      ifNoneMatch ? { 'If-None-Match': ifNoneMatch } : {},
    );
    return r.status === 304 ? null : modelResponse(r);
  }
  async headModel(name: string, ifNoneMatch?: string): Promise<Revision | null> {
    const r = await this.request(
      pathOf(name),
      'HEAD',
      undefined,
      ifNoneMatch ? { 'If-None-Match': ifNoneMatch } : {},
    );
    return r.status === 304 ? null : revision(r);
  }
  async replaceModel(model: SemanticModel, entityVersion: string) {
    return modelResponse(await this.request(pathOf(model.name), 'PUT', model, { [entity]: entityVersion }));
  }
  async deleteModel(name: string, entityVersion: string) {
    await this.request(pathOf(name), 'DELETE', undefined, { [entity]: entityVersion });
  }
}

export interface CatalogOptions {
  /** Mount at this absolute pathname, e.g. /catalog. */
  basePath?: string;
  maxBodyBytes?: number;
  /** Return true to grant access, or 401 / 403 to deny it. */
  authorize?: (request: Request) => true | 401 | 403 | Promise<true | 401 | 403>;
}
interface Stored extends Revision {
  body: string;
  summary: ModelSummary;
}
const config: ServerConfig = {
  api_versions: ['v1'],
  spec_versions: [VERSION],
  media_types: [MEDIA_TYPE],
  features: ['models', 'validate'],
};
function accepts(accept: string | null) {
  if (!accept) return true;
  const ranges = accept
    .toLowerCase()
    .split(',')
    .map((s) => s.trim().split(/\s*;\s*/));
  for (const mime of [MEDIA_TYPE, 'application/*', '*/*']) {
    const matches = ranges.filter(
      ([name, ...params]) =>
        name === mime && params.every((p) => !/^version\s*=/.test(p) || /^version\s*=\s*"?0\.3"?$/.test(p)),
    );
    if (matches.length)
      return matches.some(([, ...params]) => !params.some((p) => /^q\s*=\s*0(?:\.0*)?$/.test(p)));
  }
  return false;
}
async function readBody(request: Request, limit: number) {
  const reader = request.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0,
    text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return undefined;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}
function report(doc: unknown): ValidationResponse {
  const { valid, diagnostics } = validateModel(doc);
  const result: ValidationResponse = { valid, errors: [], warnings: [] };
  for (const { severity, code, path, message } of diagnostics) {
    const item = { code: code === 'W_NONPORTABLE' ? 'no_portable_expression' : code, path, message };
    if (severity === 'error') result.errors.push(item);
    else result.warnings.push(item);
  }
  return result;
}
/** In-memory Fetch handler. Share one instance across requests to retain revisions. */
export function createCatalog(options: CatalogOptions = {}): (request: Request) => Promise<Response> {
  const store = new Map<string, Stored>();
  const base = options.basePath?.replace(/\/+$/, '') ?? '';
  const limit = options.maxBodyBytes ?? 4 * 1024 * 1024;
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError('Expected a positive body limit');
  return async (request) => {
    const { method, headers } = request,
      url = new URL(request.url),
      head = method === 'HEAD';
    const error = (status: number, title: string, errors?: Finding[]) =>
      new Response(head ? null : JSON.stringify({ status, title, ...(errors ? { errors } : {}) }), {
        status,
        headers: {
          'Content-Type': 'application/problem+json',
          ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}),
        },
      });
    if (options.authorize) {
      const decision = await options.authorize(request);
      if (decision !== true)
        return error(decision, decision === 401 ? 'Authentication required' : 'Forbidden');
    }
    if (!url.pathname.startsWith(base + '/')) return error(404, 'Unknown catalog path');
    const path = url.pathname.slice(base.length);
    if (path === '/config' && method === 'GET') return Response.json(config);
    if (path === '/v1/models' && method === 'GET') {
      const q = url.searchParams,
        size = q.get('page_size') ?? '100',
        token = q.get('page_token'),
        filter = q.get('name_contains') ?? '';
      if (
        !/^\d+$/.test(size) ||
        Number(size) < 1 ||
        Number(size) > 1000 ||
        (token !== null && !modelName.test(token))
      )
        return error(400, 'Invalid pagination parameters');
      const names = [...store.keys()]
        .filter((name) => name.includes(filter) && (!token || name > token))
        .sort();
      const models = names.slice(0, Number(size)).map((name) => store.get(name)!.summary);
      return Response.json({
        models,
        next_page_token: names.length > models.length ? models.at(-1)!.name : null,
      });
    }
    const create = path === '/v1/models' && method === 'POST',
      validate = path === '/v1/validate' && method === 'POST';
    let name = '';
    if (!create && !validate) {
      if (!path.startsWith('/v1/models/')) return error(404, 'Unknown catalog path');
      try {
        name = decodeURIComponent(path.slice('/v1/models/'.length));
      } catch {
        return error(400, 'Invalid model name');
      }
      if (!modelName.test(name)) return error(400, 'Invalid model name');
      if (!['GET', 'HEAD', 'PUT', 'DELETE'].includes(method)) return error(405, 'Unsupported method');
    }
    if (!validate && method !== 'DELETE' && !accepts(headers.get('Accept')))
      return error(406, 'Expected the 0.3 representation');
    let model: SemanticModel | undefined;
    if (create || validate || method === 'PUT') {
      if (headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== MEDIA_TYPE)
        return error(415, 'Expected ' + MEDIA_TYPE);
      let data: unknown;
      try {
        const text = await readBody(request, limit);
        if (text === undefined) return error(413, 'Model exceeds body limit');
        data = decode(text, 'json');
      } catch {
        return error(400, 'Malformed JSON');
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) return error(400, 'Expected an object');
      if ('version' in data && typeof data.version === 'string' && data.version !== VERSION)
        return error(415, 'Unsupported model version');
      const result = report(data);
      if (validate) return Response.json(result);
      if (
        'name' in data &&
        typeof data.name === 'string' &&
        (!modelName.test(data.name) || (!create && name !== data.name))
      )
        return error(400, 'Invalid or mismatched model name');
      if (!result.valid) return error(422, 'Invalid semantic model', result.errors);
      model = data as SemanticModel;
      name = model.name;
    }
    // Perform the revision check and mutation in one synchronous turn after body reads.
    let record = store.get(name);
    if (create && record) return error(409, 'Model already exists');
    if (!create && !record) return error(404, 'Model not found');
    if (method === 'PUT' || method === 'DELETE') {
      if (!headers.has(entity)) return error(428, 'Entity version required');
      if (headers.get(entity) !== record?.entityVersion) return error(409, 'Stale entity version');
      if (method === 'DELETE') {
        store.delete(name);
        return new Response(null, { status: 204 });
      }
    }
    if (model) {
      const entityVersion = crypto.randomUUID();
      const summary: ModelSummary = {
        name,
        entity_version: entityVersion,
        version: model.version,
        updated_at: new Date().toISOString(),
        ...(model.description !== undefined ? { description: model.description } : {}),
      };
      record = { body: JSON.stringify(model), entityVersion, etag: '"' + entityVersion + '"', summary };
      store.set(name, record);
    }
    if (!record) return error(404, 'Model not found');
    const meta = { ETag: record.etag, [entity]: record.entityVersion, Vary: 'Accept' };
    if (
      !model &&
      headers
        .get('If-None-Match')
        ?.split(',')
        .some((tag) => tag.trim() === '*' || tag.trim().replace(/^W\//, '') === record!.etag)
    )
      return new Response(null, { status: 304, headers: meta });
    return new Response(head ? null : record.body, {
      status: create ? 201 : 200,
      headers: { ...meta, 'Content-Type': media, ...(create ? { Location: base + pathOf(name) } : {}) },
    });
  };
}
