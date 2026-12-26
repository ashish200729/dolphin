/// <reference types="node" />

import assert from 'node:assert/strict';
import { describe, it, type Mock, mock } from 'node:test';

import { AttachmentDraft, type DraftTools, type PickedFile } from '@/lib/attachments/draft';
import { aboutFile, guessKind } from '@/lib/attachments/file-kind';
import { ChatError } from '@/lib/chat/errors';

const picked = (name: string, change: Partial<PickedFile> = {}): PickedFile => ({
  name,
  type: '',
  size: 10,
  source: name,
  ...change,
});

type MockTools = Omit<{ [Name in keyof DraftTools]: Mock<DraftTools[Name]> }, 'createId'>;

function createDraft(change: Partial<MockTools> = {}) {
  let count = 0;
  const tools = {
    createId: () => `id-${(count += 1)}`,
    prepare: mock.fn<DraftTools['prepare']>(async ({ name }) => ({
      body: new Blob(['0123456789']),
      name,
      uri: `blob:${name}`,
      width: 4,
      height: 3,
    })),
    upload: mock.fn<DraftTools['upload']>(async (id, { name, body, width, height }) => ({
      id,
      name,
      kind: guessKind(name, '') ?? 'text',
      size: body.size,
      width,
      height,
    })),
    remove: mock.fn<DraftTools['remove']>(async () => {}),
    keep: mock.fn<DraftTools['keep']>(),
    forget: mock.fn<DraftTools['forget']>(),
    ...change,
  };
  return { draft: new AttachmentDraft(tools), tools };
}

async function settled(draft: AttachmentDraft): Promise<void> {
  while (draft.getState().files.some(({ status }) => status === 'uploading')) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const names = (draft: AttachmentDraft) => draft.getState().files.map(({ name }) => name);

describe('guessKind', () => {
  it('knows what Dolphin can read', () => {
    assert.equal(guessKind('photo', 'image/heic'), 'image');
    assert.equal(guessKind('SCAN.PDF', ''), 'pdf');
    assert.equal(guessKind('a.docx', 'application/zip'), 'document');
    assert.equal(guessKind('notes', ''), 'text');
    assert.equal(guessKind('index.ts', 'video/mp2t'), null);
    for (const name of ['a.mp4', 'a.zip', 'a.doc', 'a.xls']) assert.equal(guessKind(name, ''), null);
  });

  it('describes a file', () => {
    assert.equal(aboutFile({ kind: 'pdf', size: 1_258_291 }), 'PDF, 1.2 MB');
    assert.equal(aboutFile({ kind: 'text', size: 12 }), 'Text, 1 KB');
  });
});

describe('AttachmentDraft', () => {
  it('uploads each file at once, and gives them to the message', async () => {
    const { draft, tools } = createDraft();
    draft.add([picked('a.jpg'), picked('b.pdf')]);
    assert.deepEqual(draft.getState().files.map(({ status }) => status), ['uploading', 'uploading']);
    await settled(draft);

    const taken = draft.take();
    assert.deepEqual(taken[0], { id: 'id-1', name: 'a.jpg', kind: 'image', size: 10, width: 4, height: 3 });
    assert.equal(taken[1].name, 'b.pdf');
    assert.deepEqual(draft.getState(), { files: [], notice: null });
    // Only the picture is shown again, and nothing that is still shown is forgotten.
    assert.deepEqual(tools.keep.mock.calls.map(({ arguments: args }) => args), [['id-1', 'blob:a.jpg']]);
    assert.equal(tools.forget.mock.callCount(), 0);
  });

  it('refuses what cannot be sent, takes the rest, and says why', async () => {
    const { draft, tools } = createDraft();
    draft.add([picked('film.mp4'), picked('a.txt')]);
    assert.deepEqual(names(draft), ['a.txt']);
    assert.match(draft.getState().notice ?? '', /^film\.mp4 cannot be read/);

    draft.add([picked('big.pdf', { size: 21 * 1024 * 1024 })]);
    assert.match(draft.getState().notice ?? '', /big\.pdf is too large/);
    draft.add([picked('none.txt', { size: 0 })]);
    assert.match(draft.getState().notice ?? '', /none\.txt is empty/);
    await settled(draft);
    assert.equal(tools.upload.mock.callCount(), 1);
  });

  it('takes ten files and no more', () => {
    const { draft } = createDraft();
    draft.add(Array.from({ length: 12 }, (_, index) => picked(`${index}.txt`)));
    assert.equal(draft.getState().files.length, 10);
    assert.match(draft.getState().notice ?? '', /up to 10 files/);
  });

  it('takes a photo of any size, because it is made smaller', async () => {
    const { draft } = createDraft();
    draft.add([picked('a.jpg', { size: 60 * 1024 * 1024 })]);
    await settled(draft);
    assert.equal(draft.getState().files[0].status, 'ready');
  });

  it('takes away a photo that this device cannot open', async () => {
    const { draft, tools } = createDraft({
      prepare: mock.fn<DraftTools['prepare']>(() => Promise.reject(new Error('No picture'))),
    });
    draft.add([picked('a.heic')]);
    await settled(draft);
    assert.deepEqual(names(draft), []);
    assert.match(draft.getState().notice ?? '', /a\.heic could not be opened/);
    assert.equal(tools.upload.mock.callCount(), 0);
  });

  it('takes away what the server refuses', async () => {
    const refuse = (status: number) => () => Promise.reject(new ChatError(status === 429 ? 'unreachable' : 'rejected', '', status));
    for (const [status, words] of [[415, /cannot be read/], [429, /a lot of files today/]] as const) {
      const { draft, tools } = createDraft({ upload: mock.fn<DraftTools['upload']>(refuse(status)) });
      draft.add([picked('a.bin')]);
      await settled(draft);
      assert.deepEqual(names(draft), []);
      assert.match(draft.getState().notice ?? '', words);
      assert.equal(tools.upload.mock.callCount(), 1);
    }
  });

  it('tries again by itself, and then when the user says so, without preparing it twice', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const { draft, tools } = createDraft();
    let isDown = true;
    tools.upload.mock.mockImplementation(async (id, { name, body, width, height }) => {
      if (isDown) throw new ChatError('unreachable');
      return { id, name, kind: 'text', size: body.size, width, height };
    });
    draft.add([picked('a.txt')]);
    for (let tick = 0; tick < 20; tick += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      context.mock.timers.tick(1_000);
    }
    assert.equal(draft.getState().files[0].status, 'failed');
    assert.equal(tools.upload.mock.callCount(), 3);

    isDown = false;
    draft.retry('id-1');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(draft.getState().files[0].status, 'ready');
    assert.equal(tools.prepare.mock.callCount(), 1);
  });

  it('stops an upload that is taken away', async () => {
    let signal: AbortSignal | undefined;
    const { draft, tools } = createDraft({
      upload: mock.fn<DraftTools['upload']>((_id, _file, given) => {
        signal = given;
        return new Promise(() => {});
      }),
    });
    draft.add([picked('a.jpg')]);
    await new Promise((resolve) => setImmediate(resolve));
    draft.remove('id-1');
    assert.equal(signal?.aborted, true);
    assert.deepEqual(names(draft), []);
    assert.equal(tools.remove.mock.callCount(), 1);
    assert.deepEqual(tools.forget.mock.calls[0].arguments, ['blob:a.jpg']);
  });
});
