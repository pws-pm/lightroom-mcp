import { describe, it, expect, afterEach, jest } from '@jest/globals';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { ClientCapabilities, ElicitRequest, ElicitResult } from '@modelcontextprotocol/client';
import { createMcpServer } from '../src/create-server.js';
import type { PluginResponse } from '../src/dispatcher.js';

type Answer = (request: ElicitRequest) => Promise<ElicitResult>;
type CallFn = (action: string, params: unknown) => Promise<PluginResponse>;

const REMOVE = { photo_ids: [11, 12, 12, '13'], confirm: true };

let open: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  for (const end of open) await end.close();
  open = [];
});

async function connect(capabilities: ClientCapabilities, answer?: Answer) {
  const call = jest.fn<CallFn>().mockResolvedValue({ id: 'x', result: { success: true, removed: 3 } });
  const server = createMcpServer({ isReady: () => true, dispatcher: { call } }, { toolsets: ['core'], readOnly: false });
  const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities });
  const asked = jest.fn<Answer>(answer ?? (async () => ({ action: 'accept', content: { confirm: true } })));
  if (capabilities.elicitation) client.setRequestHandler('elicitation/create', asked);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  open.push(client, server);
  return { client, call, asked };
}

function text(result: Awaited<ReturnType<Client['callTool']>>): string {
  const [first] = result.content as Array<{ type: string; text: string }>;
  return first.text;
}

describe('user confirmation for catalog removal', () => {
  it('runs on the model\'s confirm alone when the client cannot ask', async () => {
    const { client, call, asked } = await connect({});
    const result = await client.callTool({ name: 'remove_photos_from_catalog', arguments: REMOVE });
    expect(result.isError).toBeFalsy();
    expect(call).toHaveBeenCalledTimes(1);
    expect(asked).not.toHaveBeenCalled();
  });

  it('does not ask a client that only opens links', async () => {
    const { client, call, asked } = await connect({ elicitation: { url: {} } });
    await client.callTool({ name: 'remove_photos_from_catalog', arguments: REMOVE });
    expect(call).toHaveBeenCalledTimes(1);
    expect(asked).not.toHaveBeenCalled();
  });

  it.each<ClientCapabilities>([{ elicitation: {} }, { elicitation: { form: {} } }, { elicitation: { form: {}, url: {} } }])(
    'asks the person and removes after they tick the box (%j)',
    async (capabilities) => {
      const { client, call, asked } = await connect(capabilities);
      const result = await client.callTool({ name: 'remove_photos_from_catalog', arguments: REMOVE });
      expect(result.isError).toBeFalsy();
      expect(call).toHaveBeenCalledTimes(1);
      expect(asked).toHaveBeenCalledTimes(1);
      const { params } = asked.mock.calls[0][0];
      expect(params.message).toBe(
        'Remove 3 photos from the Lightroom catalog? Catalog edits and metadata are lost. The files stay on disk.');
      expect(params).toMatchObject({
        requestedSchema: {
          type: 'object',
          properties: { confirm: { type: 'boolean', title: 'Remove 3 photos from the catalog', default: false } },
          required: ['confirm'],
        },
      });
    },
  );

  it('says "1 photo" for a single photo', async () => {
    const { client, asked } = await connect({ elicitation: {} });
    await client.callTool({ name: 'remove_photos_from_catalog', arguments: { photo_ids: [7], confirm: true } });
    expect(asked.mock.calls[0][0].params.message).toMatch(/^Remove 1 photo from the Lightroom catalog\?/);
  });

  it.each<[string, ElicitResult]>([
    ['declines', { action: 'decline' }],
    ['dismisses the form', { action: 'cancel' }],
    ['submits with the box unticked', { action: 'accept', content: { confirm: false } }],
  ])('removes nothing when the person %s', async (_case, answer) => {
    const { client, call } = await connect({ elicitation: {} }, async () => answer);
    const result = await client.callTool({ name: 'remove_photos_from_catalog', arguments: REMOVE });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe(
      'Nothing was changed: the user did not confirm this call. Do not retry it unless the user asks.');
    expect(call).not.toHaveBeenCalled();
  });

  // The SDK rejects an answer that does not fit the form, so it never counts as a yes.
  it.each<[string, Answer]>([
    ['the question fails', async () => { throw new Error('no window'); }],
    ['the form comes back without the box', async () => ({ action: 'accept', content: {} })],
  ])('removes nothing when %s', async (_case, answer) => {
    const { client, call } = await connect({ elicitation: {} }, answer);
    const result = await client.callTool({ name: 'remove_photos_from_catalog', arguments: REMOVE });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/^Nothing was changed: the confirmation request got no answer \(/);
    expect(call).not.toHaveBeenCalled();
  });

  it('does not ask about a call that fails validation', async () => {
    const { client, call, asked } = await connect({ elicitation: {} });
    const result = await client.callTool({ name: 'remove_photos_from_catalog', arguments: { photo_ids: [11] } });
    expect(result.isError).toBe(true);
    expect(asked).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });

  it('does not ask about other tools', async () => {
    const { client, call, asked } = await connect({ elicitation: {} });
    await client.callTool({ name: 'set_rating_and_flag', arguments: { photo_ids: [11], rating: 3 } });
    expect(call).toHaveBeenCalledTimes(1);
    expect(asked).not.toHaveBeenCalled();
  });
});
