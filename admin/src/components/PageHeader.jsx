export default function PageHeader({ title, children, hideTitle = false }) {
  return (
    <div className="page-header">
      {title && <h1 className={hideTitle ? 'sr-only' : undefined}>{title}</h1>}
      <div className="page-header-actions">{children}</div>
    </div>
  );
}
