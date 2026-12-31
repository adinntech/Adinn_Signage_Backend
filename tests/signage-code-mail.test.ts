import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/config/env', () => ({
  env: { SIGNAGE_MAIL_URL: 'https://mail.example/index_signage.php', SIGNAGE_MAIL_KEY: 'test-key', signageMailEnabled: true },
}));

import { sendSignageCodeMail } from '../src/modules/codeRequests/signageCodeMail';

afterEach(() => vi.unstubAllGlobals());

describe('sendSignageCodeMail', () => {
  const mail = { mailType: 'client' as const, to: ['a@x.com'], requestId: 'REQ-1', client: { clientName: 'X' }, attachments: [{ filename: 'a.pdf', content: Buffer.from('%PDF') }] };

  it('posts the structured payload with the API key and base64 attachments', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 'success' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await sendSignageCodeMail(mail);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://mail.example/index_signage.php');
    expect(init.headers['X-API-Key']).toBe('test-key');
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ mailtype: 'client', toEmail: ['a@x.com'], ccEmail: [], requestId: 'REQ-1', attachments: [{ filename: 'a.pdf', base64: Buffer.from('%PDF').toString('base64') }] });
  });

  it('throws the API message when the PHP service rejects the mail', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 'error', message: 'Unauthorized' }), { status: 401 })));
    await expect(sendSignageCodeMail(mail)).rejects.toThrow('Unauthorized');
  });

  it('throws a clear error when the service is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    await expect(sendSignageCodeMail(mail)).rejects.toThrow('could not be reached');
  });
});
