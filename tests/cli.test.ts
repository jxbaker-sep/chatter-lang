import { run } from '../src/cli';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

describe('chatter CLI', () => {
  let errSpy: jest.SpyInstance;
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    errSpy.mockRestore();
    logSpy.mockRestore();
  });

  test('prints usage and exits non-zero when no args', () => {
    const code = run([]);
    expect(code).toBe(1);
    expect(errSpy).toHaveBeenCalledWith('Usage: chatter [--no-warn] <filepath> [arg1 arg2 ...]');
  });

  test('prints error and exits non-zero when file missing', () => {
    const fake = path.join(os.tmpdir(), `nonexistent-${Date.now()}`);
    const code = run([fake]);
    expect(code).toBe(1);
    expect(errSpy).toHaveBeenCalledWith(`File does not exist: ${fake}`);
  });

  describe('--no-warn', () => {
    let tmp: string;
    let stderrSpy: jest.SpyInstance;

    beforeEach(() => {
      tmp = path.join(os.tmpdir(), `chatter-warn-${Date.now()}-${Math.random()}.chatter`);
      // An unused function produces a warning.
      fs.writeFileSync(tmp, 'function unused is\n    say "x"\nend function\nsay "ran"\n');
      stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    });

    afterEach(() => {
      stderrSpy.mockRestore();
      fs.unlinkSync(tmp);
    });

    const warningText = () => stderrSpy.mock.calls.map(c => String(c[0])).join('');

    test('warnings are shown by default', () => {
      expect(run([tmp])).toBe(0);
      expect(warningText()).toContain("unused function 'unused'");
      expect(logSpy).toHaveBeenCalledWith('ran');
    });

    test('--no-warn before the file path silences warnings', () => {
      expect(run(['--no-warn', tmp])).toBe(0);
      expect(warningText()).not.toContain('warning');
      expect(logSpy).toHaveBeenCalledWith('ran');
    });

    test('--no-warn after the file path is passed to the script, not the CLI', () => {
      expect(run([tmp, '--no-warn'])).toBe(0);
      expect(warningText()).toContain("unused function 'unused'");
    });

    test('--no-warn does not silence errors', () => {
      fs.writeFileSync(tmp, 'fail "boom"\n');
      expect(run(['--no-warn', tmp])).toBe(1);
      expect(errSpy.mock.calls.map(c => String(c[0])).join('')).toContain('fail: boom');
    });

    test('an unknown option is rejected with usage', () => {
      expect(run(['--bogus', tmp])).toBe(1);
      expect(errSpy).toHaveBeenCalledWith('Unknown option: --bogus');
    });

    test('--no-warn alone prints usage', () => {
      expect(run(['--no-warn'])).toBe(1);
      expect(errSpy).toHaveBeenCalledWith('Usage: chatter [--no-warn] <filepath> [arg1 arg2 ...]');
    });
  });

  test('returns 0 when file contains valid Chatter code', () => {
    const tmp = path.join(os.tmpdir(), `chatter-test-${Date.now()}.chatter`);
    fs.writeFileSync(tmp, '# valid chatter program\n');
    try {
      const code = run([tmp]);
      expect(code).toBe(0);
    } finally {
      fs.unlinkSync(tmp);
    }
  });

  describe('error locations are relative to the cwd', () => {
    let root: string;
    let cwdSpy: jest.SpyInstance;

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatter-loc-'));
      fs.mkdirSync(path.join(root, 'day01'));
      fs.writeFileSync(
        path.join(root, 'day01', 'main.chatter'),
        'use f from "./common"\nf 1\n',
      );
      cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(root);
    });

    afterEach(() => {
      cwdSpy.mockRestore();
      fs.rmSync(root, { recursive: true });
    });

    const entry = () => path.join(root, 'day01', 'main.chatter');
    const writeCommon = (body: string) =>
      fs.writeFileSync(
        path.join(root, 'day01', 'common.chatter'),
        `export function f takes number n returns number is\n${body}\nend function\n`,
      );
    const common = path.join('day01', 'common.chatter');

    test('compile error in an imported module', () => {
      writeCommon('  return zz');
      expect(run([entry()])).toBe(1);
      expect(errSpy.mock.calls[0][0]).toBe(
        `error: Undefined variable: 'zz'\n --> ${common}:2:10`,
      );
    });

    test('runtime error in an imported module', () => {
      writeCommon('  return n / 0');
      expect(run([entry()])).toBe(1);
      expect(errSpy.mock.calls[0][0]).toContain(` --> ${common}:2:10`);
    });

    test('warning in an imported module', () => {
      writeCommon('  constant q is 1\n  return n');
      const stderrSpy = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
      try {
        expect(run([entry()])).toBe(0);
        expect(stderrSpy.mock.calls[0][0]).toContain(` --> ${common}:2:3`);
      } finally {
        stderrSpy.mockRestore();
      }
    });

    test('error in a std: module points at the real file', () => {
      fs.writeFileSync(entry(), 'use wrap from "std:list"\nwrap 1 in 0\n');
      expect(run([entry()])).toBe(1);
      const m = / --> (.*):\d+:\d+$/.exec(errSpy.mock.calls[0][0]);
      expect(path.resolve(root, m![1])).toBe(
        path.resolve(__dirname, '..', 'stdlib', 'list.chatter'),
      );
    });

    test('error in the entry file keeps its source caret', () => {
      fs.writeFileSync(entry(), 'say 1 / 0\n');
      expect(run([entry()])).toBe(1);
      const out = errSpy.mock.calls[0][0];
      expect(out).toContain(` --> ${path.join('day01', 'main.chatter')}:1:5`);
      expect(out).toContain('1 | say 1 / 0');
    });
  });
});
