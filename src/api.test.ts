import { describe, expect, it } from 'vitest';
import { errorCode, errorText } from './api';

describe('api error helpers', () => {
  it('extracts coded relay errors (Step-Up & IP_BLOCKED)', () => {
    expect(errorCode({ code: 'STEP_UP_REQUIRED', message: 'need totp' })).toBe('STEP_UP_REQUIRED');
    expect(errorCode({ code: 'STEP_UP_TOTP_NOT_ENABLED', message: 'enable 2fa' })).toBe('STEP_UP_TOTP_NOT_ENABLED');
    expect(errorCode({ code: 'IP_BLOCKED', message: 'blocked' })).toBe('IP_BLOCKED');
    expect(errorCode('plain error')).toBeNull();
    expect(errorCode(new Error('boom'))).toBeNull();
    expect(errorCode(null)).toBeNull();
  });

  it('extracts human-readable error text from strings, Errors, and coded payloads', () => {
    expect(errorText({ code: 'STEP_UP_REQUIRED', message: '请完成两步验证' }, 'fallback')).toBe('请完成两步验证');
    expect(errorText({ code: 'STEP_UP_REQUIRED', message: '' }, 'fallback')).toBe('fallback');
    expect(errorText('网络超时', 'fallback')).toBe('网络超时');
    expect(errorText(new Error('bad json'), 'fallback')).toBe('bad json');
    expect(errorText(undefined, 'fallback')).toBe('fallback');
  });
});
