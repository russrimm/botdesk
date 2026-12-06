import { describe, expect, it } from 'vitest';
import { fakeJpeg, fakePng } from '@botdesk/computer-core/testing';
import { XdotoolDriver } from './xdotool-driver';
import type { CommandOptions, CommandResult, CommandRunner } from './xdotool-driver';

interface Call {
  file: string;
  args: string[];
  options: CommandOptions;
}

function recorder(handler: (call: Call) => Partial<CommandResult> = () => ({})): { runner: CommandRunner; calls: Call[] } {
  const calls: Call[] = [];
  const runner: CommandRunner = async (file, args, options = {}) => {
    const call = { file, args, options };
    calls.push(call);
    return { code: 0, stdout: Buffer.alloc(0), stderr: '', timedOut: false, ...handler(call) };
  };
  return { runner, calls };
}

describe('XdotoolDriver command lines', () => {
  it('builds mouse commands with rounded coordinates and X button numbers', async () => {
    const { runner, calls } = recorder();
    const driver = new XdotoolDriver({ display: ':77', runner });
    await driver.moveMouse(10.4, 20.6);
    await driver.mouseDown('left');
    await driver.mouseUp('right');
    await driver.click(5, 6, 'middle', 1);
    await driver.click(5, 6, 'left', 2);
    await driver.click(1, 2, 'back', 1);
    expect(calls.map((c) => c.args)).toEqual([
      ['mousemove', '10', '21'],
      ['mousedown', '1'],
      ['mouseup', '3'],
      ['mousemove', '5', '6', 'click', '2'],
      ['mousemove', '5', '6', 'click', '--repeat', '2', '--delay', '60', '1'],
      ['mousemove', '1', '2', 'click', '8'],
    ]);
    expect(calls.every((c) => c.file === 'xdotool' && c.options.env?.DISPLAY === ':77')).toBe(true);
  });

  it('scrolls with wheel buttons: 4/5 vertical, 6/7 horizontal', async () => {
    const { runner, calls } = recorder();
    const driver = new XdotoolDriver({ runner });
    await driver.scroll(100, 200, 0, 3);
    await driver.scroll(100, 200, 0, -2);
    await driver.scroll(100, 200, 4, 0);
    await driver.scroll(100, 200, -1, 1);
    expect(calls.map((c) => c.args.slice(3).join(' '))).toEqual([
      'click --repeat 3 --delay 15 5',
      'click --repeat 2 --delay 15 4',
      'click --repeat 4 --delay 15 7',
      'click --repeat 1 --delay 15 5 click --repeat 1 --delay 15 6',
    ]);
  });

  it('types text through stdin, never as an argument', async () => {
    const { runner, calls } = recorder();
    const driver = new XdotoolDriver({ runner, typeDelayMs: 5 });
    await driver.typeText('hello "world" $HOME -rf\nnext line');
    const call = calls[0] as Call;
    expect(call.args).toEqual(['type', '--delay', '5', '--clearmodifiers', '--file', '-']);
    expect(call.options.input).toBe('hello "world" $HOME -rf\nnext line');
    expect(JSON.stringify(call.args)).not.toContain('world');
  });

  it('presses chords and single keys with key names that xdotool understands', async () => {
    const { runner, calls } = recorder();
    const driver = new XdotoolDriver({ runner });
    await driver.key(['CTRL', 'A']);
    await driver.key(['ENTER']);
    await driver.keyDown('Shift');
    await driver.keyUp('ArrowLeft');
    expect(calls.map((c) => c.args)).toEqual([
      ['key', '--', 'ctrl+a'],
      ['key', '--', 'Return'],
      ['keydown', '--', 'shift'],
      ['keyup', '--', 'Left'],
    ]);
  });

  it('reads the display size once per short interval and the active window title', async () => {
    const { runner, calls } = recorder((call) => {
      if (call.args[0] === 'getdisplaygeometry') return { stdout: Buffer.from('1280 800\n') };
      if (call.args[0] === 'getactivewindow') return { stdout: Buffer.from('My App\n') };
      return {};
    });
    const driver = new XdotoolDriver({ runner });
    expect(await driver.displaySize()).toMatchObject({ width: 1280, height: 800 });
    await driver.displaySize();
    expect(calls.filter((c) => c.args[0] === 'getdisplaygeometry')).toHaveLength(1);
    expect(await driver.activeWindowTitle()).toBe('My App');
  });

  it('answers an empty title when there is no active window and reports failed commands with the reason', async () => {
    const { runner } = recorder((call) => (call.args[0] === 'getactivewindow' ? { code: 1 } : { code: 1, stderr: 'Cannot open display: :99\n' }));
    const driver = new XdotoolDriver({ runner });
    expect(await driver.activeWindowTitle()).toBe('');
    await expect(driver.ping()).rejects.toThrow('xdotool getdisplaygeometry failed: Cannot open display: :99');
  });
});

describe('XdotoolDriver screenshots', () => {
  it('uses the fastest tool that works (scrot, then import, then xwd) and remembers it', async () => {
    const jpeg = Buffer.from(fakeJpeg('x'));
    const { runner, calls } = recorder((call) => {
      if (call.file === 'scrot') return { code: 127, stderr: 'scrot: command not found' };
      if (call.file === 'import') return { stdout: jpeg };
      return {};
    });
    const driver = new XdotoolDriver({ runner });
    const image = await driver.capture({ format: 'jpeg', quality: 70 });
    expect(image.mime).toBe('image/jpeg');
    expect(image.width).toBe(8);
    expect(driver.activeCaptureTool).toBe('import');
    expect(calls.find((c) => c.file === 'import')?.args).toEqual(['-silent', '-window', 'root', '-quality', '70', 'jpeg:-']);
    calls.length = 0;
    await driver.capture({ format: 'png', quality: 70 });
    expect(calls.map((c) => c.file)).toEqual(['import']);
    expect(calls[0]?.args.at(-1)).toBe('png:-');
  });

  it('falls back to xwd piped through convert and fails with the last reason when nothing works', async () => {
    const png = Buffer.from(fakePng('p'));
    const { runner, calls } = recorder((call) => {
      if (call.file === 'xwd') return { stdout: Buffer.from('XWD') };
      if (call.file === 'convert') return { stdout: png };
      return { code: 127, stderr: `${call.file}: command not found` };
    });
    const driver = new XdotoolDriver({ runner });
    const image = await driver.capture({ format: 'png', quality: 50 });
    expect(image.mime).toBe('image/png');
    expect(calls.find((c) => c.file === 'convert')?.options.input?.toString()).toBe('XWD');

    const failing = new XdotoolDriver({ runner: recorder(() => ({ code: 1, stderr: 'boom' })).runner });
    await expect(failing.capture({ format: 'jpeg', quality: 50 })).rejects.toThrow('The screenshot failed: xwd: boom');
  });

  it('honors a forced capture tool', async () => {
    const { runner, calls } = recorder((call) => (call.file === 'import' ? { stdout: Buffer.from(fakeJpeg('z')) } : { code: 1, stderr: 'nope' }));
    const driver = new XdotoolDriver({ runner, captureTool: 'import' });
    await driver.capture({ format: 'jpeg', quality: 80 });
    expect(calls.map((c) => c.file)).toEqual(['import']);
    const scrotOnly = new XdotoolDriver({ runner, captureTool: 'scrot' });
    await expect(scrotOnly.capture({ format: 'jpeg', quality: 80 })).rejects.toThrow('scrot');
  });
});
