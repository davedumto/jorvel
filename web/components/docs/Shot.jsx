/** A screenshot from /public/docs, with a caption. Clicking it opens the picture at full size. */
export default function Shot({ name, alt, caption, width, height }) {
  const src = `/docs/${name}.jpg`;
  return (
    // A small crop is shown at its own size, never stretched.
    <figure className="docs-shot" style={{ maxWidth: width }}>
      <a href={src} target="_blank" rel="noreferrer">
        <img src={src} alt={alt} width={width} height={height} loading="lazy" />
      </a>
      <figcaption>{caption}</figcaption>
    </figure>
  );
}
