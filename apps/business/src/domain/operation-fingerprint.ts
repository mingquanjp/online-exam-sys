/** @file Tạo biểu diễn JSON ổn định để ledger nhận ra thao tác phát lại có cùng nội dung. */

import { hash } from 'node:crypto';

type CanonicalValue = string | number | boolean | null | CanonicalValue[] | CanonicalBody;
type CanonicalBody = { readonly [key: string]: CanonicalValue };

/**
 * @brief Mã hóa cây DTO thành JSON theo thứ tự key của giao thức.
 * @param value Giá trị đã qua schema, với key ASCII và số nguyên an toàn.
 * @returns Chuỗi JSON không có khoảng trắng phân cách.
 */
function encodeCanonical(value: CanonicalValue): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(encodeCanonical).join(',')}]`;
  }

  // Ghép trực tiếp để JSON.stringify không sắp lại những key giống số theo giá trị số.
  const fields = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${encodeCanonical(value[key])}`);
  return `{${fields.join(',')}}`;
}

/**
 * @brief Tạo canonical JSON và SHA-256 fingerprint theo 03 §10.2.
 * @param type Tên thao tác đã được kiểm tra theo giao thức.
 * @param body DTO đã validate, normalize và áp dụng default.
 * @returns Chuỗi canonical và digest hex thường của các byte UTF-8.
 * @note Caller chỉ truyền type/body nghiệp vụ. Giữ ID envelope, token và password ngoài đầu vào.
 */
export function canonicalOperation(type: string, body: CanonicalBody): Readonly<{ utf8: string; sha256_hex: string }> {
  const utf8 = encodeCanonical({ body, type });
  const sha256_hex = hash('sha256', utf8, 'hex');
  return { utf8, sha256_hex };
}
