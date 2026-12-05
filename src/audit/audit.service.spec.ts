import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import { type AuditEntry, AuditLogger } from './audit-logger';
import { AuditService } from './audit.service';

function setup() {
  const entries: AuditEntry[] = [];
  const logger = new AuditLogger();
  logger.sink = (line) => entries.push(JSON.parse(line) as AuditEntry);
  return { service: new AuditService(logger), entries };
}

function fakeReq(headers: Record<string, string> = {}, url = '/sms/v1/messages?x=1') {
  return { method: 'POST', url, originalUrl: url, headers } as unknown as IncomingMessage;
}

function fakeRes() {
  const res = new EventEmitter() as EventEmitter & {
    headers: Record<string, string>;
    headersSent: boolean;
    statusCode: number;
    writableFinished: boolean;
    setHeader(name: string, value: string): void;
  };
  res.headers = {};
  res.headersSent = false;
  res.statusCode = 200;
  res.writableFinished = false;
  res.setHeader = (name, value) => {
    res.headers[name] = value;
  };
  return res;
}

describe('AuditService', () => {
  it('reuses a safe x-request-id and echoes it on the response', () => {
    const { service } = setup();
    const res = fakeRes();
    const record = service.start(fakeReq({ 'x-request-id': 'abc-123' }), res as never);
    expect(record.requestId).toBe('abc-123');
    expect(res.headers['x-request-id']).toBe('abc-123');
  });

  it.each(['has space', 'a'.repeat(129), 'a, b', ''])(
    'replaces an unsafe x-request-id (%j) with a new one',
    (bad) => {
      const { service } = setup();
      const res = fakeRes();
      const record = service.start(fakeReq({ 'x-request-id': bad }), res as never);
      expect(record.requestId).toMatch(/^[0-9a-f-]{36}$/);
      expect(res.headers['x-request-id']).toBe(record.requestId);
    },
  );

  it('writes nothing until the response ends, then exactly one line', () => {
    const { service, entries } = setup();
    const res = fakeRes();
    const record = service.start(fakeReq({ 'x-request-id': 'r1' }), res as never);
    record.caller = 'billing';
    record.provider = 'sms';
    expect(entries).toHaveLength(0);

    res.headersSent = true;
    res.statusCode = 201;
    res.writableFinished = true;
    res.emit('finish');
    res.emit('close');

    expect(entries).toHaveLength(1);
    expect(Object.keys(entries[0])).toEqual([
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
    expect(entries[0]).toMatchObject({
      requestId: 'r1',
      caller: 'billing',
      provider: 'sms',
      method: 'POST',
      path: '/sms/v1/messages',
      status: 201,
      egressError: null,
      aborted: false,
    });
    expect(new Date(entries[0].ts).toISOString()).toBe(entries[0].ts);
    expect(typeof entries[0].durationMs).toBe('number');
  });

  it('records the gateway error code and a null caller before authentication', () => {
    const { service, entries } = setup();
    const res = fakeRes();
    const record = service.start(fakeReq(), res as never);
    record.egressError = 'unauthenticated';
    res.headersSent = true;
    res.statusCode = 401;
    res.writableFinished = true;
    res.emit('finish');
    expect(entries[0]).toMatchObject({
      caller: null,
      provider: null,
      status: 401,
      egressError: 'unauthenticated',
    });
  });

  it('marks a connection that closed early as aborted with a null status', () => {
    const { service, entries } = setup();
    const res = fakeRes();
    service.start(fakeReq(), res as never);
    res.emit('close');
    expect(entries[0]).toMatchObject({ status: null, aborted: true });
  });

  it('keeps the query string out of the line', () => {
    const { service, entries } = setup();
    const res = fakeRes();
    service.start(fakeReq({}, '/sms/v1/messages?api_key=secret'), res as never);
    res.emit('close');
    expect(JSON.stringify(entries[0])).not.toContain('secret');
  });
});
