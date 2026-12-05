import { type AuditEntry, AuditLogger, auditPath, MAX_AUDIT_PATH_LENGTH } from './audit-logger';

const entry: AuditEntry = {
  ts: '2026-12-05T10:00:00.000Z',
  requestId: 'req-1',
  caller: 'billing',
  provider: 'sms',
  method: 'POST',
  path: '/sms/v1/messages',
  status: 200,
  durationMs: 12,
  egressError: null,
  aborted: false,
};

function capture() {
  const lines: string[] = [];
  const logger = new AuditLogger();
  logger.sink = (line) => lines.push(line);
  return { logger, lines };
}

describe('AuditLogger', () => {
  it('writes one JSON line with the fields in a fixed order', () => {
    const { logger, lines } = capture();
    logger.log(entry);
    expect(lines).toHaveLength(1);
    expect(lines[0].endsWith('\n')).toBe(true);
    expect(lines[0].slice(0, -1)).not.toContain('\n');
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual([
      'ts',
      'requestId',
      'caller',
      'provider',
      'method',
      'path',
      'status',
      'durationMs',
      'egressError',
      'aborted',
    ]);
    expect(parsed).toEqual(entry);
  });

  it('keeps nulls for an aborted gateway error', () => {
    const { logger, lines } = capture();
    logger.log({ ...entry, caller: null, provider: null, status: null, aborted: true });
    expect(JSON.parse(lines[0])).toMatchObject({
      caller: null,
      provider: null,
      status: null,
      aborted: true,
    });
  });

  it('drops fields that are not part of the entry', () => {
    const { logger, lines } = capture();
    const extra = { ...entry, authorization: 'Bearer secret', query: 'k=v' };
    logger.log(extra);
    expect(lines[0]).not.toContain('secret');
    expect(lines[0]).not.toContain('k=v');
  });

  it('cannot be split into two lines by the path', () => {
    const { logger, lines } = capture();
    logger.log({ ...entry, path: '/sms/a\n{"forged":true}' });
    expect(lines[0].slice(0, -1)).not.toContain('\n');
  });

  it('writes to stdout by default', () => {
    const write = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      new AuditLogger().log(entry);
      expect(write).toHaveBeenCalledWith(`${JSON.stringify(entry)}\n`);
    } finally {
      write.mockRestore();
    }
  });
});

describe('auditPath', () => {
  it.each([
    ['/sms/v1/messages', '/sms/v1/messages'],
    ['/sms/v1/messages?to=66812345678&key=x', '/sms/v1/messages'],
    ['/sms?x=1', '/sms'],
    ['/', '/'],
    ['/a?b?c', '/a'],
  ])('%s -> %s', (url, path) => {
    expect(auditPath(url)).toBe(path);
  });

  it(`caps the path at ${MAX_AUDIT_PATH_LENGTH} chars`, () => {
    expect(auditPath('/' + 'a'.repeat(2000) + '?q=1')).toHaveLength(MAX_AUDIT_PATH_LENGTH);
  });
});
