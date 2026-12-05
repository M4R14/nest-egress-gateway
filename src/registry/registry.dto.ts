import 'reflect-metadata';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  ArrayUnique,
  Equals,
  IsArray,
  IsBoolean,
  IsDefined,
  IsInt,
  IsNotEmptyObject,
  IsObject,
  IsOptional,
  IsPositive,
  IsString,
  Matches,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
  registerDecorator,
  type ValidationOptions,
} from 'class-validator';
import { REQUEST_ID_HEADER } from '../audit/request-id';
import { DEFAULT_CIRCUIT_BREAKER, HTTP_METHODS } from './provider-config';

/** Names that would collide with the gateway's own routes. */
export const RESERVED_PROVIDER_NAMES: ReadonlySet<string> = new Set(['healthz']);

/** Used for provider and caller names alike. */
export const PROVIDER_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const TOKEN_SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** Few on purpose: every listed header is checked, and each one is a place to forget to strip. */
export const MAX_CALLER_TOKEN_HEADERS = 5;

/** Several hashes exist only so an old and a new token can overlap during rotation. */
export const MAX_TOKEN_HASHES = 5;

/**
 * Headers the gateway must never let a config overwrite: they control
 * framing or routing of the outgoing request, so a typo here could break
 * or redirect every call.
 */
const FORBIDDEN_AUTH_HEADERS: ReadonlySet<string> = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'keep-alive',
  'proxy-connection',
]);

/**
 * Headers that cannot carry a caller token: the cookie and proxy credential
 * headers are never forwarded for their own reasons, and the request id is
 * kept, forwarded and written to the audit log, so a token there would leak.
 */
const FORBIDDEN_TOKEN_HEADERS: ReadonlySet<string> = new Set([
  ...FORBIDDEN_AUTH_HEADERS,
  'cookie',
  'proxy-authorization',
  REQUEST_ID_HEADER,
]);

/** RFC 9110 token characters. */
const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

/** What is wrong with one `callerTokenHeaders` entry, or undefined when it is fine. */
function tokenHeaderProblem(name: string): string | undefined {
  if (!HEADER_NAME_PATTERN.test(name)) return 'not a valid HTTP header name';
  if (name !== name.toLowerCase()) return 'must be lower case';
  if (FORBIDDEN_TOKEN_HEADERS.has(name)) return 'cannot carry a caller token';
  return undefined;
}

/** Parses a URL, or returns undefined so each rule can stay independent. */
function tryParseUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/** Small factory so each custom rule is a one-line predicate. */
function rule(name: string, test: (value: unknown) => boolean, message: string) {
  return (options?: ValidationOptions): PropertyDecorator =>
    (target, propertyKey) =>
      registerDecorator({
        name,
        target: target.constructor,
        propertyName: propertyKey as string,
        options: { message, ...options },
        validator: { validate: test },
      });
}

// Rules below pass when the value is not a parsable URL: IsParsableUrl reports that case alone.
const IsParsableUrl = rule('isParsableUrl', (v) => tryParseUrl(v) !== undefined, 'not a valid URL');
const IsHttpUrl = rule(
  'isHttpUrl',
  (v) => {
    const url = tryParseUrl(v);
    return !url || url.protocol === 'https:' || url.protocol === 'http:';
  },
  'must be http or https',
);
const HasNoCredentials = rule(
  'hasNoCredentials',
  (v) => {
    const url = tryParseUrl(v);
    return !url || !(url.username || url.password);
  },
  'must not contain credentials',
);
const HasNoQueryOrFragment = rule(
  'hasNoQueryOrFragment',
  (v) => {
    const url = tryParseUrl(v);
    return !url || !(url.search || url.hash);
  },
  'must not contain a query or fragment',
);
const IsAllowedAuthHeader = rule(
  'isAllowedAuthHeader',
  (v) => typeof v !== 'string' || !FORBIDDEN_AUTH_HEADERS.has(v.toLowerCase()),
  'header cannot be used for auth',
);

/** Where a provider's key comes from. Only env in v0.1; other stores come later. */
export class KeyRefDto {
  @IsString()
  @Matches(/^[A-Z_][A-Z0-9_]*$/, { message: 'env var names are UPPER_SNAKE_CASE' })
  env!: string;
}

export class HeaderAuthDto {
  @Equals('header', { message: 'type must be "header"' })
  type!: 'header';

  /** RFC 9110 token characters. */
  @IsString()
  @Matches(HEADER_NAME_PATTERN, { message: 'not a valid HTTP header name' })
  @IsAllowedAuthHeader()
  name!: string;

  /** Text put before the key, for example "Bearer ". */
  @IsString()
  @Matches(/^[^\r\n]*$/, { message: 'must not contain line breaks' })
  prefix: string = '';

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => KeyRefDto)
  key!: KeyRefDto;
}

/** Optional per-provider override; any field left out keeps its default. */
export class CircuitBreakerDto {
  /** opossum opens when the rate is above this, so 100 would never open. */
  @IsInt()
  @Min(1)
  @Max(99)
  errorThresholdPercentage: number = DEFAULT_CIRCUIT_BREAKER.errorThresholdPercentage;

  @IsInt()
  @Min(1)
  @Max(10_000)
  volumeThreshold: number = DEFAULT_CIRCUIT_BREAKER.volumeThreshold;

  @IsInt()
  @Min(1_000)
  @Max(600_000)
  rollingCountTimeoutMs: number = DEFAULT_CIRCUIT_BREAKER.rollingCountTimeoutMs;

  @IsInt()
  @Min(1_000)
  @Max(3_600_000)
  resetTimeoutMs: number = DEFAULT_CIRCUIT_BREAKER.resetTimeoutMs;
}

const isKnownMethod = (method: unknown): boolean =>
  (HTTP_METHODS as readonly unknown[]).includes(method);

// Passes for a non-array: IsArray reports that case alone.
const isMethodList = (value: unknown): boolean =>
  !Array.isArray(value) || value.every(isKnownMethod);

/** Like `rule`, but names the offending items; class-validator's `each` would not. */
function IsMethodList(options?: ValidationOptions): PropertyDecorator {
  return (target, propertyKey) =>
    registerDecorator({
      name: 'isMethodList',
      target: target.constructor,
      propertyName: propertyKey as string,
      options,
      validator: {
        validate: isMethodList,
        defaultMessage: (args) => {
          const bad = (args?.value as unknown[]).filter((m) => !isKnownMethod(m));
          const shown = bad.map((m) => JSON.stringify(m)).join(', ');
          return `invalid method ${shown}; use uppercase names from ${HTTP_METHODS.join(', ')}`;
        },
      },
    });
}

/** Names every bad `callerTokenHeaders` entry with its reason. Non-strings are reported by IsString. */
function IsCallerTokenHeaderList(options?: ValidationOptions): PropertyDecorator {
  const bad = (value: unknown): string[] =>
    (Array.isArray(value) ? value : []).flatMap((item: unknown) => {
      const problem = typeof item === 'string' ? tokenHeaderProblem(item) : undefined;
      return problem === undefined ? [] : [`${JSON.stringify(item)} ${problem}`];
    });
  return (target, propertyKey) =>
    registerDecorator({
      name: 'isCallerTokenHeaderList',
      target: target.constructor,
      propertyName: propertyKey as string,
      options,
      validator: {
        validate: (value) => bad(value).length === 0,
        defaultMessage: (args) => bad(args?.value).join('; '),
      },
    });
}

/** An `allowedPaths` entry in object form. A plain string means every method. */
export class PathRuleDto {
  /** Pattern grammar is checked by the loader (path-pattern.ts). */
  @IsString()
  path!: string;

  @IsArray({ message: 'is required; write the path as a plain string to allow every method' })
  @ArrayNotEmpty({ message: 'at least one method is required' })
  @ArrayUnique({ message: 'must not contain duplicates' })
  @IsMethodList()
  methods!: string[];
}

export class ProviderConfigDto {
  @IsString()
  @IsParsableUrl()
  @IsHttpUrl()
  @HasNoCredentials()
  @HasNoQueryOrFragment()
  upstream!: string;

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => HeaderAuthDto)
  auth!: HeaderAuthDto;

  /** Idle timeout on the upstream socket, so long streams keep working. */
  @IsInt()
  @IsPositive()
  @Max(300_000)
  timeoutMs: number = 30_000;

  /** Each name must also be defined under `callers`; the loader checks that. */
  @IsArray()
  @ArrayNotEmpty({ message: 'at least one caller is required' })
  @IsString({ each: true })
  @ArrayUnique({ message: 'must not contain duplicates' })
  allowedCallers!: string[];

  /**
   * Strings or `{ path, methods }` objects. class-validator cannot check an
   * array of mixed types, so only the array itself is checked here; the
   * loader checks each entry (pattern grammar, PathRuleDto, duplicates).
   */
  @IsArray()
  @ArrayNotEmpty({
    message: 'at least one path pattern is required; use "/**" to allow every path',
  })
  allowedPaths!: unknown[];

  /** Opt-in for private, loopback and CGNAT upstreams; see ip-policy.ts. */
  @IsBoolean()
  allowPrivateNetwork: boolean = false;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => CircuitBreakerDto)
  circuitBreaker?: CircuitBreakerDto;
}

/** A fixed window: at most `points` requests per `durationSeconds`, per gateway instance. */
export class RateLimitDto {
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  points!: number;

  @IsInt()
  @Min(1)
  @Max(86_400)
  durationSeconds!: number;
}

/** Applies to every caller that does not set its own. */
export class DefaultsDto {
  // ValidateIf, not IsOptional: IsOptional would let `rateLimit: null` through.
  @ValidateIf((_, value) => value !== undefined)
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => RateLimitDto)
  rateLimit?: RateLimitDto;
}

/** Gateway-wide settings. Every field is optional; the loader fills in the defaults. */
export class GatewayDto {
  /**
   * Headers a caller may send its token in. "authorization" is read as
   * `Bearer <token>`, any other header as the raw token.
   */
  @ValidateIf((_, value) => value !== undefined)
  @IsArray({ message: 'must be a list of lower-case header names' })
  @ArrayNotEmpty({ message: 'at least one header is required' })
  @ArrayMaxSize(MAX_CALLER_TOKEN_HEADERS, {
    message: `at most ${MAX_CALLER_TOKEN_HEADERS} headers`,
  })
  @ArrayUnique({ message: 'must not contain duplicates' })
  @IsString({ each: true })
  @IsCallerTokenHeaderList()
  callerTokenHeaders?: string[];
}

export class CallerConfigDto {
  /**
   * One hash string, or a list of up to 5 while a token is being rotated.
   * A single string is turned into a one-item list so the rest of the code
   * only sees a list. Anything else is left alone for the checks below.
   */
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? [value] : value))
  @IsArray({
    message: `must be the SHA-256 of the token as 64 lowercase hex chars, or a list of 1 to ${MAX_TOKEN_HASHES} of them`,
  })
  @ArrayNotEmpty({ message: 'at least one token hash is required' })
  @ArrayMaxSize(MAX_TOKEN_HASHES, {
    message: `at most ${MAX_TOKEN_HASHES} token hashes per caller`,
  })
  @ArrayUnique({ message: 'must not contain duplicates' })
  @Matches(TOKEN_SHA256_PATTERN, {
    each: true,
    message: 'must be the SHA-256 of the token as 64 lowercase hex chars',
  })
  tokenSha256!: string[];

  @ValidateIf((_, value) => value !== undefined)
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => RateLimitDto)
  rateLimit?: RateLimitDto;
}

/**
 * class-validator cannot check the values of a name -> entry map, so
 * `callers` and `providers` are only checked for shape here; each entry is
 * validated as a CallerConfigDto or ProviderConfigDto by the loader.
 */
export class RegistryFileDto {
  @ValidateIf((_, value) => value !== undefined)
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => DefaultsDto)
  defaults?: DefaultsDto;

  @ValidateIf((_, value) => value !== undefined)
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => GatewayDto)
  gateway?: GatewayDto;

  @IsObject()
  @IsNotEmptyObject({}, { message: 'at least one caller is required' })
  callers!: Record<string, unknown>;

  @IsObject()
  @IsNotEmptyObject({}, { message: 'at least one provider is required' })
  providers!: Record<string, unknown>;
}
