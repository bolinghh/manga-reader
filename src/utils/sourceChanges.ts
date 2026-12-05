function normalize(path: string) {
  return path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function contains(parent: string, path: string) {
  return path === parent || path.startsWith(`${parent}/`)
}

/** File events affect only overlapping sources; an event without paths invalidates its root. */
export function sourceWasChanged(location: string, root: string, paths: readonly string[]) {
  const source = normalize(location), watched = normalize(root)
  if (!source || !watched || !contains(watched, source)) return false
  if (!paths.length) return true
  return paths.some(path => {
    const changed = normalize(path)
    return !!changed && (contains(source, changed) || contains(changed, source))
  })
}
