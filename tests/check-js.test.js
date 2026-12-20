import { describe, expect, it, vi } from 'vitest';
import { checkJavaScriptFiles, syntaxCheckFailureOutput } from '../scripts/check-js.mjs';

function spawnReturning(result) {
    return vi.fn(() => result);
}

describe('scripts/check-js.mjs diagnostics', () => {
    it('reports the spawnSync failure reason instead of only the generic fallback', () => {
        const error = Object.assign(new Error('spawnSync node EPERM'), { code: 'EPERM' });
        const spawn = spawnReturning({ status: null, signal: null, stdout: '', stderr: '', error });
        const outcome = checkJavaScriptFiles({ files: ['src/example.js'], spawn });
        expect(spawn).toHaveBeenCalledWith(process.execPath, ['--check', 'src/example.js'], { encoding: 'utf8' });
        expect(outcome.ok).toBe(false);
        expect(outcome.exitCode).toBe(1);
        expect(outcome.output).toContain('spawnSync node EPERM');
        expect(outcome.output).toContain('EPERM');
        expect(outcome.output).not.toBe('Syntax check failed: src/example.js\n');
    });

    it('keeps syntax error output and the fallback for non-zero exits', () => {
        expect(syntaxCheckFailureOutput('src/a.js', { status: 1, stderr: 'SyntaxError: bad\n', stdout: '' }))
            .toBe('SyntaxError: bad\n');
        expect(syntaxCheckFailureOutput('src/a.js', { status: 1, stderr: '', stdout: '' }))
            .toBe('Syntax check failed: src/a.js\n');
    });

    it('reports success count', () => {
        const spawn = spawnReturning({ status: 0, stdout: '', stderr: '' });
        expect(checkJavaScriptFiles({ files: ['a.js', 'b.js'], spawn })).toEqual({ ok: true, count: 2 });
        expect(spawn).toHaveBeenCalledTimes(2);
    });
});
