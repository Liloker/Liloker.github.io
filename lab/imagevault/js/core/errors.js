// Error codes and user-visible texts — identical to mac-encoder/imagevault/errors.py (§8).
export const ERROR_MESSAGES = Object.freeze({
  E_CAPACITY: '当前图片空间不足，请选择更大尺寸的图片',
  E_ZIP_LIMIT: '当前版本支持的 ZIP 最大为 8 MiB',
  E_PNG_FORMAT: '请导入编码器生成的 PNG 原文件',
  E_NOT_STEGO: '未检测到 ImageVault 嵌入数据',
  E_HEADER: '图片数据已损坏或版本不兼容',
  E_AUTH: '密码不正确，或图片文件已被修改',
  E_HASH: '提取失败，文件完整性校验未通过',
  E_MEMORY: '文件过大，请换设备或缩小载体',
  E_CANCELLED: '操作已取消，未生成输出文件',
  E_IMAGE: '无法读取载体图片，请选择 JPG 或 PNG 照片',
  E_PASSWORD: '密码为空，或两次输入的密码不一致',
  E_PASSWORD_REQUIRED: '该图片中的数据已加密，请输入密码',
  E_IO: '文件读写失败',
  E_SELFCHECK: '编码自检未通过，未生成输出文件',
  E_READ: '无法读取，请检查口令或图片文件',
  E_BROWSER: '当前浏览器缺少解码所需功能，请使用 iOS 16.4 及以上的 Safari，并通过 HTTPS 打开',
});

export class ImageVaultError extends Error {
  constructor(code, detail) {
    if (!(code in ERROR_MESSAGES)) throw new Error(`unknown error code ${code}`);
    super(`${code}: ${ERROR_MESSAGES[code]}${detail ? ` (${detail})` : ''}`);
    this.name = 'ImageVaultError';
    this.code = code;
    this.detail = detail || null;
  }

  get userMessage() {
    return ERROR_MESSAGES[this.code];
  }
}

export function fail(code, detail) {
  return new ImageVaultError(code, detail);
}
