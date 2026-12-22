export type BreadcrumbLink = { label: string; onClick(): void; disabled?: boolean };

/**
 * @brief Hiển thị vị trí và lối về mục gốc theo vai trò, không lưu lịch sử điều hướng.
 * @param props Màn hiện tại, các cấp cha và callback do màn sở hữu cung cấp; disabled giữ khóa thao tác đang xử lý.
 * @returns Điều hướng về mục gốc và các cấp cha của màn hiện tại.
 */
export function Breadcrumbs({ onHome, homeLabel = 'Phòng thi', parents = [], current, disabled = false }: {
  onHome(): void; homeLabel?: string; parents?: BreadcrumbLink[]; current: string; disabled?: boolean;
}) {
  const links = [{ label: homeLabel, onClick: onHome }, ...parents];
  return <nav className="breadcrumbs" aria-label="Đường dẫn trang">
    <ol>{links.map((link, index) => <li key={index}>
      <button type="button" className="link" disabled={disabled || link.disabled} onClick={link.onClick}>{link.label}</button>
      <span className="breadcrumb-separator" aria-hidden="true">/</span>
    </li>)}<li><span aria-current="page">{current}</span></li></ol>
  </nav>;
}
