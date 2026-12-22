export type BreadcrumbLink = { label: string; onClick(): void; disabled?: boolean };

/**
 * @brief Hiển thị vị trí trong ứng dụng và lối về thẳng danh sách phòng, không lưu lịch sử điều hướng.
 * @param props Màn hiện tại, các cấp cha và callback do màn sở hữu cung cấp; disabled giữ khóa thao tác đang xử lý.
 */
export function Breadcrumbs({ onHome, parents = [], current, disabled = false }: {
  onHome(): void; parents?: BreadcrumbLink[]; current: string; disabled?: boolean;
}) {
  const links = [{ label: 'Phòng thi', onClick: onHome }, ...parents];
  return <nav className="breadcrumbs" aria-label="Đường dẫn trang">
    <ol>{links.map((link, index) => <li key={index}>
      <button type="button" className="link" disabled={disabled || link.disabled} onClick={link.onClick}>{link.label}</button>
      <span className="breadcrumb-separator" aria-hidden="true">/</span>
    </li>)}<li><span aria-current="page">{current}</span></li></ol>
  </nav>;
}
