/** Banco em memória só com o que as travas de cobrança usam do PostgREST. */
type Row = Record<string, any>
export function fakeDb(tables: Record<string, Row[]>) {
  const query = (name: string) => {
    const rows = (tables[name] ||= [])
    const filters: ((row: Row) => boolean)[] = []
    let patch: Row | null = null
    const found = () => rows.filter(row => filters.every(filter => filter(row)))
    const run = () => {
      if (patch) found().forEach(row => Object.assign(row, patch))
      return { data: found(), error: null }
    }
    const api: any = {
      select: () => api,
      eq: (key: string, value: unknown) => { filters.push(row => row[key] === value); return api },
      in: (key: string, values: unknown[]) => { filters.push(row => values.includes(row[key])); return api },
      gte: (key: string, value: string) => { filters.push(row => row[key] >= value); return api },
      order: () => api,
      limit: () => api,
      update: (value: Row) => { patch = value; return api },
      insert: async (value: Row) => {
        if (value.key && rows.some(row => row.key === value.key)) return { error: { message: 'duplicate key value violates unique constraint' } }
        rows.push(structuredClone(value)); return { error: null }
      },
      upsert: async (value: Row) => {
        const old = rows.find(row => row.key === value.key)
        if (old) Object.assign(old, structuredClone(value)); else rows.push(structuredClone(value))
        return { error: null }
      },
      single: async () => found()[0] ? { data: found()[0], error: null } : { data: null, error: { message: 'no rows' } },
      maybeSingle: async () => ({ data: found()[0] || null, error: null }),
      then: (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) => Promise.resolve().then(run).then(resolve, reject),
    }
    return api
  }
  return { from: query, tables } as any
}
