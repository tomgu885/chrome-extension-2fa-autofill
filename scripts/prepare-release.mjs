import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const [version, directory] = process.argv.slice(2);
const filename = `local-authenticator-${version}.zip`;
const digest = createHash('sha256').update(await readFile(join(directory, filename))).digest('hex');
if (!process.env.EXPECTED_DIGEST || digest !== process.env.EXPECTED_DIGEST.replace(/^sha256:/, '')) {
  throw new Error('Downloaded ZIP does not match the tested build digest; release preparation stopped.');
}
await writeFile(join(directory, 'SHA256SUMS.txt'), `${digest}  ${filename}\n`);
await writeFile(join(directory, 'release-notes.md'), `本地验证器 v${version}

下载 Assets 中的 \`${filename}\`，解压后在 Chrome 的 \`chrome://extensions\` 开启开发者模式，选择「加载已解压的扩展程序」并选中包含 \`manifest.json\` 的目录。无需登录 GitHub，无需 Chrome Web Store 或 Node.js。

本扩展仅在本机保存账号、生成验证码、读取 TOTP 设置链接及粘贴/选择的二维码图片，保留本地加密备份导出/恢复，不提供 Chrome 云同步。扩展不会上传 seed 或含 seed 的加密账号库，扩展页面和后台禁止网络连接。请通过本地加密备份文件迁移账号。

重新打开扩展时，账号列表会自动恢复上次选中的分组、「全部」或「收藏」。筛选偏好只保存在本机，不影响添加账号时的默认分组。

账号列表支持创建分组、按组筛选、批量修改分组和确认后批量删除。添加账号时默认使用上次在下拉框中选择的分组，空分组也会保存在本地加密备份中。

从旧版升级会保留本地账号；旧版已上传的云端密文不会因本次升级自动删除，其他仍在使用旧版的设备应一并升级。

安装包来自此 tag 对应提交通过核心测试、类型检查和 Chromium 端到端测试的构建，附带 \`SHA256SUMS.txt\` 供校验。

[完整安装与使用说明](https://github.com/tomgu885/chrome-extension-2fa-autofill/blob/v${version}/README.md)
`);
console.log('Verified versioned release ZIP, checksum, and notes prepared.');
