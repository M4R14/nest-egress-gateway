import type { IncomingHttpHeaders } from 'node:http';
import type { CallerAuth } from './caller-auth';
import { CallerAuthService } from './caller-auth.service';

describe('CallerAuthService', () => {
  it('passes the headers to the CallerAuth and returns its caller', () => {
    const authenticate = jest.fn<ReturnType<CallerAuth['authenticate']>, [IncomingHttpHeaders]>(
      () => ({ name: 'billing' }),
    );
    const service = new CallerAuthService({ authenticate });
    const headers = { authorization: 'Bearer x' };

    expect(service.authenticate(headers)).toEqual({ name: 'billing' });
    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(authenticate).toHaveBeenCalledWith(headers);
  });

  it('returns undefined when the CallerAuth refuses the request', () => {
    const service = new CallerAuthService({ authenticate: () => undefined });
    expect(service.authenticate({})).toBeUndefined();
  });
});
