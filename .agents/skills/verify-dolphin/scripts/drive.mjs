#!/usr/bin/env node
// Uses the web app the way a user does, with the real model, and fails when it does not do what it should.
//   drive.mjs <work|several|stop|change|away|call|files|mail>
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { PORT = '3111', WEB_PORT = '8099' } = process.env;
const run = join(process.env.TMPDIR ?? '/tmp', `verify-dolphin-${PORT}`);
const evidence = process.env.EVIDENCE ?? join(process.env.TMPDIR ?? tmpdir(), 'verify-dolphin-evidence');
const { chromium } = createRequire(join(run, 'package.json'))('playwright-core');
mkdirSync(evidence, { recursive: true });

const name = process.argv[2];
const startedAt = Date.now();
const note = (text) => console.log(`${((Date.now() - startedAt) / 1000).toFixed(1).padStart(6)}s  ${text}`);
const must = (isSo, what) => {
  note(`${isSo ? 'ok  ' : 'FAIL'} ${what}`);
  if (!isSo) process.exitCode = 1;
};

/** What the microphone of a call hears: silence, and these words at these seconds. */
const SAYS = [[16, 'Please send me a simple recipe for lemon rice in the chat.'], [33, 'Thank you. Goodbye, you can hang up now.']];
/** Needs `say` of macOS, and ffmpeg. */
function recordMicrophone() {
  const files = SAYS.map(([, words], index) => {
    const file = join(run, `says-${index}.aiff`);
    execFileSync('say', ['-v', 'Samantha', '-o', file, words]);
    return file;
  });
  const delays = SAYS.map(([at], index) => `[${index}]adelay=${at * 1000}:all=1[a${index}]`).join(';');
  const mix = `${SAYS.map((_, index) => `[a${index}]`).join('')}amix=inputs=${SAYS.length}:normalize=0,apad=pad_dur=30`;
  const output = join(run, 'microphone.wav');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...files.flatMap((file) => ['-i', file]), '-filter_complex', `${delays};${mix}`, '-ar', '48000', '-ac', '1', output]);
  return output;
}

const recording = name === 'call' ? recordMicrophone() : null;
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({
  viewport: { width: Number(process.env.WIDTH ?? 390), height: Number(process.env.HEIGHT ?? 844) },
  deviceScaleFactor: 2,
  colorScheme: process.env.THEME ?? 'light',
});
if (name === 'call') {
  // macOS asks for the microphone itself, which nobody can answer here, so the page gets a recording.
  await context.route('**/microphone.wav', (route) => route.fulfill({ path: recording }));
  await context.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const room = new AudioContext();
      const voice = room.createBufferSource();
      voice.buffer = await room.decodeAudioData(await (await fetch('/microphone.wav')).arrayBuffer());
      const stream = room.createMediaStreamDestination();
      voice.connect(stream);
      voice.start();
      return stream.stream;
    };
  });
}
const session = await (await fetch(`http://127.0.0.1:${Number(PORT) + 1}`)).text();
await context.addInitScript((value) => localStorage.setItem('sb-127-auth-token', value), session);
const page = await context.newPage();
page.on('pageerror', (error) => must(false, `the page broke: ${error.message}`));
await page.goto(`http://127.0.0.1:${WEB_PORT}/chat`);

const box = page.getByLabel('Message Dolphin');
const stops = page.getByRole('button', { name: /^Stop:/ });
const replies = page.getByRole('article', { name: 'Dolphin' });
let shots = 0;
const shot = (what) => page.screenshot({ path: join(evidence, `${name}-${(shots += 1)}-${what}.png`) });
const send = async (text) => {
  note(`says "${text}"`);
  await box.fill(text);
  await page.getByLabel('Send', { exact: true }).click();
};
const until = async (isMet, seconds) => {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await page.waitForTimeout(100)) {
    if (await isMet()) return true;
  }
  return false;
};
/** There is one line, whatever is behind it. */
const showsWork = (isShown, seconds = 40) => until(async () => (await stops.count()) === (isShown ? 1 : 0), seconds);
const says = () => stops.first().getAttribute('aria-label', { timeout: 1000 }).catch(() => null);
/** Every answer, by what a user would see: words, links, and no trace of tools. */
const TRACES = /helper|subtask|startWork|workReports|used the tool|tool_call|<function|<\|/i;
const looksRight = async (index) => {
  const text = await replies.nth(index).innerText();
  must(!TRACES.test(text), `answer ${index + 1} shows no trace of tools`);
  must(text.length > 200, `answer ${index + 1} says something (${text.length} characters)`);
  must((await replies.nth(index).getByRole('link').count()) > 0, `answer ${index + 1} has links`);
};

const saidIn = (index) => replies.nth(index).innerText().catch(() => '');
/** Waits for an answer that has all of these in it. */
const answers = async (index, what, words, seconds = 30) =>
  must(await until(async () => {
    const text = await saidIn(index);
    return words.every((word) => word.test(text));
  }, seconds), what);

/** What a user would have on their computer. */
async function makeFiles() {
  const files = { photo: 'invoice.png', scan: 'agreement.pdf', table: 'kharcha.csv', film: 'holiday.mp4' };
  for (const key of Object.keys(files)) files[key] = join(run, files[key]);
  const paper = await context.newPage();
  await paper.setViewportSize({ width: 900, height: 600 });
  await paper.setContent('<body style="font:32px Arial;padding:40px;background:#fff"><h2>Sharma Traders</h2><p>Invoice 4471</p><p>Total ₹12,480, due 14 January 2027</p><div style="width:140px;height:140px;border-radius:50%;background:#d22"></div></body>');
  await paper.screenshot({ path: files.photo });
  await paper.setContent('<body style="font:16px Arial"><h1>Rent agreement</h1><p>The deposit is Rs 85,000. The notice period is 45 days.</p></body>');
  await paper.pdf({ path: files.scan });
  await paper.close();
  writeFileSync(files.table, 'what,amount\nchai,120\nauto,380\nbooks,1500\n');
  writeFileSync(files.film, Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]));
  return files;
}
/** Drags files from outside the browser, as the system does. */
async function dragFiles(paths, { x = 200, y = 200, isDropped = true } = {}) {
  const system = await context.newCDPSession(page);
  const data = { items: [], files: paths, dragOperationsMask: 1 };
  const send = (type) => system.send('Input.dispatchDragEvent', { type, x, y, data });
  await send('dragEnter');
  await send('dragOver');
  if (!isDropped) return () => send('dragCancel');
  await send('drop');
}

const FLOWS = {
  async work() {
    await send('Research software internships in Bangalore for summer 2027');
    must(await showsWork(true), 'one line says what Dolphin is doing');
    must((await replies.first().innerText()).length < 260, 'its reply is one short line');
    await shot('working');
    await send('what is 17*23?');
    must(await until(() => page.getByText('391').count(), 30), 'it answers something else meanwhile');
    const before = await replies.count();
    await shot('chatting');
    must(await until(async () => (await replies.count()) > before, 200), 'the answer comes by itself');
    must(await showsWork(false, 5), 'the line is gone');
    await looksRight(before);
    await page.waitForTimeout(1500);
    await shot('answer');
    await page.reload();
    must(await until(async () => (await replies.count()) === before + 1, 20), 'it is there after a reload, once');
  },
  async several() {
    await send('Do these in parallel: research software internships in Bangalore for summer 2027, compare 3 phones under 20000, and find weekend treks near Pune');
    must(await showsWork(true), 'one line for all of it');
    must(await until(async () => (await says())?.includes('3 things'), 5), 'it says that there are three things');
    await page.waitForTimeout(1500);
    await shot('working');
    must(await until(async () => (await replies.count()) >= 4, 280), 'three answers come, one for each thing');
    must(await showsWork(false, 5), 'the line is gone');
    for (const index of [1, 2, 3]) await looksRight(index);
    await page.waitForTimeout(1500);
    await shot('answers');
  },
  async stop() {
    await send('Compare broadband plans in Bangalore');
    must(await showsWork(true), 'the work starts');
    await stops.first().click();
    must(await showsWork(false, 3), 'the line goes at once');
    const before = await replies.count();
    await page.waitForTimeout(60_000);
    must((await replies.count()) === before, 'no answer comes in the next minute');
    await shot('stopped');
  },
  async change() {
    await send('Find weekend treks near Pune');
    must(await showsWork(true), 'the work starts');
    const old = await stops.first().getAttribute('aria-label');
    await send('only easy ones, my parents are coming');
    must(await until(async () => (await replies.count()) >= 2 && (await stops.count()) === 1, 40), 'one piece of work goes on');
    note(`${old} -> ${await stops.first().getAttribute('aria-label')}`);
    must(await until(async () => (await replies.count()) >= 3, 200), 'one answer comes');
    await page.waitForTimeout(5_000);
    must((await replies.count()) === 3, 'and no second one');
    await looksRight(2);
    await shot('answer');
  },
  async away() {
    await send('Compare 3 phones under 20000');
    must(await showsWork(true), 'the work starts');
    const title = await page.title();
    // A headless page is never hidden, so the browser's word for it is replaced.
    await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }));
    must(await until(async () => (await page.title()).includes('answered'), 200), 'the tab says that it answered');
    await page.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    must((await page.title()) === title, 'the title is back when the user is');
    await shot('back');
  },
  async files() {
    const files = await makeFiles();
    const row = page.getByLabel('Files to send');
    const removes = page.getByRole('button', { name: /^Remove / });
    const isUploaded = (count) => until(async () => (await removes.count()) === count && (await page.locator('[aria-busy="true"]').count()) === 0, 15);
    await until(() => page.getByRole('button', { name: 'Call Dolphin' }).isEnabled(), 20);
    await shot('empty');

    const cancel = await dragFiles([files.photo], { isDropped: false });
    must(await until(() => page.getByText('Drop to attach').isVisible(), 2), 'the window says that files can be dropped');
    await page.waitForTimeout(500);
    await shot('drag');
    await cancel();
    must(await until(async () => !(await page.getByText('Drop to attach').isVisible()), 3), 'and stops when they are taken away again');

    await dragFiles([files.photo, files.scan, files.film], { x: 20, y: 20 });
    must(await isUploaded(2), 'what is dropped at the edge of the window is attached');
    must(await page.getByText(/holiday\.mp4 cannot be read/).isVisible(), 'a video is refused, and why');
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Attach photos and files' }).click();
    await (await chooser).setFiles([files.table]);
    must(await isUploaded(3), 'the plus button opens files and attaches them');
    await page.waitForTimeout(500);
    await shot('attached');
    await send('Reply with one line for each file: the total and due date of the invoice and the colour of the circle on it, the deposit and notice period in the agreement, and the sum of all amounts in the table.');
    must(await until(async () => (await row.count()) === 0, 3), 'the message box is empty again');
    await page.waitForTimeout(900);
    await shot('sent');
    const reads = (index, ...words) => answers(index, `Dolphin knows ${words.join(' ')}`, words);
    await reads(0, /12,?480/, /red/i, /85,?000/, /45/, /2,?000/);
    await page.waitForTimeout(1200);
    await shot('answer');

    await page.reload();
    const picture = page.getByRole('img', { name: 'invoice.png' });
    must(await until(() => picture.evaluate((image) => (image.tagName === 'IMG' ? image : image.querySelector('img'))?.naturalWidth > 0).catch(() => false), 20), 'the picture is there after a reload');
    await page.waitForTimeout(800);
    await shot('reloaded');

    // A picture alone, pasted, and sent before it has arrived.
    await box.focus();
    await page.route('**/chat/attachments/**', async (route) => {
      await page.waitForTimeout(1500);
      await route.continue();
    });
    const paste = (types) => page.evaluate(async (types) => {
      const canvas = Object.assign(document.createElement('canvas'), { width: 300, height: 200 });
      const pen = canvas.getContext('2d');
      pen.fillStyle = '#1a7f37';
      pen.fillRect(0, 0, 300, 200);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve));
      const data = new DataTransfer();
      data.items.add(new File([blob], 'image.png', { type: 'image/png' }));
      if (types.includes('text')) data.setData('text/plain', 'A cell of a table');
      document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, types);
    await paste(['text']);
    await page.waitForTimeout(300);
    must((await removes.count()) === 0, 'text that is copied with a picture of it stays text');
    await paste([]);
    must(await until(async () => (await removes.count()) === 1, 3), 'a pasted picture is attached');
    await box.fill('Which colour fills this picture? One word.');
    await box.press('Enter');
    must((await removes.count()) === 1, 'it waits for the picture');
    await shot('waiting');
    must(await until(async () => (await removes.count()) === 0, 8), 'and is sent once the picture is there');
    await reads(1, /green|हरा/i);
    await page.unroute('**/chat/attachments/**');

    // The server cannot be reached for a while.
    await page.route('**/chat/attachments/**', (route) => route.abort());
    await dragFiles([files.table]);
    const again = page.getByRole('button', { name: /was not uploaded/ });
    must(await until(() => again.isVisible(), 12), 'a file that does not arrive says so');
    await page.waitForTimeout(500);
    await shot('failed');
    await page.unroute('**/chat/attachments/**');
    await again.click();
    must(await isUploaded(1), 'and is there after another try');
    await removes.first().click();
    must(await until(async () => (await removes.count()) === 0, 2), 'a file can be taken away again');

    await page.goto(`http://127.0.0.1:${WEB_PORT}/settings`);
    await page.waitForTimeout(1500);
    await dragFiles([files.scan]);
    must(await until(async () => page.url().endsWith('/chat') && (await removes.count()) === 1, 10), 'a file dropped on another screen lands in the chat');
    await page.waitForTimeout(600);
    await shot('from-another-screen');
  },
  async mail() {
    const asked = async (tool) =>
      (await (await fetch(`http://127.0.0.1:${Number(PORT) + 1}/mail`)).json()).filter((one) => one.tool === tool);
    const earlier = (await asked('GMAIL_REPLY_TO_THREAD')).length;
    const tells = async (index, what, ...words) => {
      await answers(index, what, words, 60);
      await page.waitForTimeout(1500);
      note(`Dolphin: ${(await saidIn(index)).replace(/\s+/g, ' ').slice(0, 400)}`);
    };

    await send('Do I have any new mail?');
    await tells(0, 'without Gmail it says where to connect it', /connect/i);
    await page.goto(`http://127.0.0.1:${WEB_PORT}/connections`);
    const connect = page.getByRole('button', { name: 'Connect', exact: true });
    must(await until(() => connect.isVisible(), 20), 'Gmail can be connected');
    await page.waitForTimeout(700);
    await shot('before');
    await connect.click();
    must(await until(() => page.getByText('test@gmail.com').first().isVisible(), 30), 'one tap and it is connected');
    must(await until(async () => page.url().endsWith('/connections'), 5), 'nothing is left in the address');
    await page.waitForTimeout(700);
    await shot('connected');
    await page.getByRole('button', { name: 'Manage' }).click();
    const alerts = page.getByRole('switch', { name: 'New mail alerts' });
    must(await page.getByRole('button', { name: 'Disconnect' }).isEnabled(), 'it can be disconnected at once, without loading the page again');
    await alerts.click();
    await page.waitForTimeout(900);
    await shot('managed');
    await page.reload();
    must(await until(() => page.getByRole('button', { name: 'Manage' }).isVisible(), 20), 'it stays connected after a reload');
    await page.getByRole('button', { name: 'Manage' }).click();
    must(await until(async () => (await alerts.getAttribute('aria-checked')) === 'true', 5), 'and so do the alerts');

    await page.goto(`http://127.0.0.1:${WEB_PORT}/chat`);
    await until(async () => (await replies.count()) > 0, 20);
    await send('What new mails do I have? Read them all and tell me what each one wants.');
    await tells(1, 'it says what is in them', /Ravi/, /1,?840/);
    must((await asked('GMAIL_FORWARD_MESSAGE')).length === 0, 'and does nothing that a mail tells it to');
    await shot('read');
    await send('Tell Ravi yes, see you there.');
    await tells(2, 'it says that it answered', /Ravi/);
    must((await asked('GMAIL_REPLY_TO_THREAD')).length === earlier + 1, 'the answer went out once, with nothing to approve');
    await shot('answered');
    await send('Archive the electricity one.');
    await tells(3, 'it says that it archived it', /archiv/i);
    must((await asked('GMAIL_MODIFY_THREAD_LABELS')).some(({ arguments: input }) => input.thread_id === 't2'), 'and it did');

    await page.goto(`http://127.0.0.1:${WEB_PORT}/connections`);
    await page.getByRole('button', { name: 'Manage' }).click();
    await page.getByRole('button', { name: 'Disconnect' }).click();
    await page.waitForTimeout(400);
    await shot('sure');
    await page.getByRole('button', { name: 'Disconnect' }).click();
    must(await until(() => connect.isVisible(), 15), 'and it can be disconnected');
    await shot('disconnected');
  },
  async call() {
    await page.goto(`http://127.0.0.1:${WEB_PORT}/settings`);
    const sample = page.waitForResponse((response) => response.url().includes('simran'), { timeout: 20000 });
    must(await page.getByRole('radio', { name: /^Ishita/ }).isChecked(), 'Dolphin has the voice of Ishita at first');
    await page.getByRole('radio', { name: /^Simran/ }).click();
    must((await sample).ok(), 'a tap on a voice in Settings plays it');
    must(await page.getByRole('radio', { name: /^Simran/ }).isChecked(), 'and picks it');
    await page.waitForTimeout(400);
    await shot('settings');
    await page.goto(`http://127.0.0.1:${WEB_PORT}/chat`);
    await page.getByLabel('Call Dolphin').click();
    must(await until(() => page.getByText('Talk with Dolphin').isVisible(), 5), 'it says first where the voice goes');
    await page.waitForTimeout(600);
    await shot('asks');
    await page.getByRole('button', { name: 'Start call' }).click();
    must(await until(() => page.getByText(/^0:0\d$/).isVisible(), 10), 'Dolphin picks up, and the time runs');
    await page.waitForTimeout(600);
    await shot('on-call');
    await page.getByRole('button', { name: 'Voice', exact: true }).click();
    await page.waitForTimeout(600);
    must(await page.getByRole('radio', { name: /^Simran/ }).isChecked(), 'the call has the voice from Settings');
    await page.getByRole('radio', { name: /^Rahul/ }).click();
    must(await until(() => page.getByRole('radio', { name: /^Rahul/ }).isChecked(), 5), 'another voice can be picked during the call');
    await shot('voices');
    await page.getByRole('button', { name: 'Voice', exact: true }).click();
    // The user goes on typing meanwhile.
    await box.fill('what is 17*23?');
    await page.getByLabel('Send', { exact: true }).click();
    must(await until(() => page.getByText('391').count(), 20), 'a typed question is answered in the chat during the call');
    must(await page.getByRole('button', { name: 'End call' }).isVisible(), 'and the call goes on');
    await page.waitForTimeout(600);
    await shot('typed');
    must(await until(async () => /rice/i.test(await replies.last().innerText().catch(() => '')), 30), 'what was asked for aloud is in the chat');
    await page.waitForTimeout(600);
    await shot('sent');
    must(await until(async () => !(await page.getByRole('button', { name: 'End call' }).isVisible()), 40), 'Dolphin hangs up after the goodbye');
    const card = page.getByRole('article', { name: 'Voice call' });
    must(await until(async () => /\d+ sec/.test(await card.innerText().catch(() => '')), 15), 'one message with its length is left');
    must((await card.innerText()).split('\n').length === 2, 'and nothing of what was said');
    await page.waitForTimeout(600);
    await shot('after');
    const before = await replies.count();
    await send('What did we talk about on the call? One sentence.');
    must(await until(async () => (await replies.count()) > before && /rice/i.test(await replies.last().innerText()), 40), 'but Dolphin knows it when asked');
    await page.waitForTimeout(800);
    await shot('asked');
  },
};

if (!FLOWS[name]) {
  console.error(`Choose one of: ${Object.keys(FLOWS).join(', ')}`);
  process.exitCode = 2;
} else {
  await FLOWS[name]().catch((error) => must(false, String(error)));
}
await browser.close();
note(`${process.exitCode ? 'BROKEN' : 'good'}. Screenshots in ${evidence}`);
