import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCli } from '../../src/cli.js';
import { BUILTIN_TEMPLATES, getTemplate, listTemplates } from '../../src/core/template/index.js';

describe('Template System', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ahub-template-test-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  describe('Core Templates', () => {
    it('provides all standard templates', () => {
      const templates = listTemplates();
      const ids = templates.map((t) => t.id);

      expect(ids).toContain('overlay');
      expect(ids).toContain('profile');
      expect(ids).toContain('mcp');
      expect(ids).toContain('custom-target');
      expect(ids).toContain('machine');
      expect(ids).toContain('skill');
      expect(ids).toContain('rule');
    });

    it('getTemplate returns undefined for unknown template and handles case-insensitivity', () => {
      expect(getTemplate('unknown-type')).toBeUndefined();
      expect(getTemplate('OVERLAY')?.id).toBe('overlay');
      expect(getTemplate('  Profile  ')?.id).toBe('profile');
    });

    it('overlay template contains required fields', () => {
      const overlayTpl = BUILTIN_TEMPLATES.overlay;
      expect(overlayTpl.content).toContain('name:');
      expect(overlayTpl.content).toContain('profile:');
      expect(overlayTpl.content).toContain('targets:');
    });
  });

  describe('CLI Commands', () => {
    it('ahub template list prints templates', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const program = buildCli();
      program.exitOverride();

      await program.parseAsync(['node', 'ahub', 'template', 'list']);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('AgentHub 标准配置模板列表'));
      logSpy.mockRestore();
    });

    it('ahub template show prints template content', async () => {
      const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      const program = buildCli();
      program.exitOverride();

      await program.parseAsync(['node', 'ahub', 'tpl', 'show', 'overlay']);
      expect(writeSpy).toHaveBeenCalledWith(BUILTIN_TEMPLATES.overlay.content);
      writeSpy.mockRestore();
    });

    it('ahub template show handles unknown template gracefully', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const program = buildCli();
      program.exitOverride();

      await program.parseAsync(['node', 'ahub', 'template', 'show', 'non-existent']);
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('未知模板类型'));
      errSpy.mockRestore();
    });

    it('ahub template new creates template file and honors --force flag', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const targetFile = path.join(tmpDir, 'custom-overlay.yaml');

      const program1 = buildCli();
      program1.exitOverride();
      await program1.parseAsync(['node', 'ahub', 'template', 'new', 'overlay', targetFile]);

      const content = await fs.readFile(targetFile, 'utf-8');
      expect(content).toBe(BUILTIN_TEMPLATES.overlay.content);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('成功生成'));

      // 再次创建且不加 --force 应报错
      const program2 = buildCli();
      program2.exitOverride();
      await program2.parseAsync(['node', 'ahub', 'template', 'new', 'overlay', targetFile]);
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('目标文件已存在'));

      // 使用 --force 应成功覆盖
      errSpy.mockClear();
      const program3 = buildCli();
      program3.exitOverride();
      await program3.parseAsync([
        'node',
        'ahub',
        'template',
        'new',
        'overlay',
        targetFile,
        '--force',
      ]);
      expect(errSpy).not.toHaveBeenCalled();

      logSpy.mockRestore();
      errSpy.mockRestore();
    });
  });
});
