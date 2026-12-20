// Compare the same units the store replaces, including an entire repository profile.
export function settingsBaseline(source, patch, group) {
  return Object.fromEntries(Object.entries(patch).map(([key, value]) => {
    const old = source?.[key] ?? null;
    const nested = group !== 'repositories' && value && typeof value === 'object' && !Array.isArray(value);
    return [key, nested ? settingsBaseline(old, value, key) : old];
  }));
}

// Each repository profile is replaced as a whole. Other settings accept partial maps.
export function changes(before, after, group) {
  const patch = {};
  for (const [key, value] of Object.entries(after)) {
    const old = before[key];
    if (value === old) continue;
    if (value && typeof value === 'object' && old) {
      if (group === 'repositories' || Array.isArray(value)) {
        if (JSON.stringify(value) === JSON.stringify(old)) continue;
      } else {
        const nested = changes(old, value, key);
        if (Object.keys(nested).length) patch[key] = nested;
        continue;
      }
    }
    patch[key] = value;
  }
  return patch;
}
