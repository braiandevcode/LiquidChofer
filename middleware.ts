// BLOQUEO EL ACCESO DESDE NODOS DE SALIDA DE TOR ANTES DE SERVIR CUALQUIER ARCHIVO ESTATICO.
const TOR_LIST_URL: string = 'https://check.torproject.org/torbulkexitlist'
const REFRESH_INTERVAL_MS: number = 60 * 60 * 1000
const FETCH_TIMEOUT_MS: number = 5000

let torExitNodes: ReadonlySet<string> = new Set<string>()
let lastFetchedAt: number = 0
let refreshInFlight: Promise<void> | null = null

// NORMALIZO LA IP PARA COMPARAR IPv4, IPv6 E IPv4 MAPEADA.
const normalizeClientIp = (rawIp: string): string => {
  const trimmedIp: string = rawIp.trim().toLowerCase().split('%')[0] ?? ''
  if (trimmedIp.startsWith('::ffff:')) {
    const mappedIpv4: string = trimmedIp.slice(7)
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(mappedIpv4)) return mappedIpv4
  }
  return trimmedIp.includes(':') ? `${trimmedIp}/128` : trimmedIp
}

// PARSEO EL TEXTO PLANO (UNA IP POR LINEA) DESCARTANDO VACIAS, COMENTARIOS Y LINEAS INVALIDAS.
const parseTorExitList = (text: string): Set<string> => {
  const parsed: Set<string> = new Set<string>()
  for (const line of text.split(/\r?\n/)) {
    const normalizedIp: string = normalizeClientIp(line.trim())
    if (normalizedIp && !normalizedIp.startsWith('#')) parsed.add(normalizedIp)
  }
  return parsed
}

// HAGO FAIL-OPEN: SI EL ORIGEN FALLA O DEVUELVE UNA LISTA VACIA, CONSERVO LA ANTERIOR.
const refreshTorExitNodes = async (): Promise<void> => {
  const controller: AbortController = new AbortController()
  const timeoutId: ReturnType<typeof setTimeout> = setTimeout(
    () => controller.abort(),
    FETCH_TIMEOUT_MS,
  )

  try {
    const response: Response = await fetch(TOR_LIST_URL, { signal: controller.signal })
    if (!response.ok) return

    const parsed: Set<string> = parseTorExitList(await response.text())
    if (parsed.size === 0) return

    torExitNodes = parsed
    lastFetchedAt = Date.now()
  } catch {
    // NO BLOQUEO TODO EL SITIO POR UN FALLO DE RED EXTERNO.
  } finally {
    clearTimeout(timeoutId)
  }
}

// COMPARTO UNA SOLA DESCARGA ENTRE REQUESTS CONCURRENTES Y LA REPITO CADA HORA.
const ensureFreshTorList = async (): Promise<void> => {
  if (lastFetchedAt > 0 && Date.now() - lastFetchedAt < REFRESH_INTERVAL_MS && torExitNodes.size > 0) return
  if (!refreshInFlight) {
    refreshInFlight = refreshTorExitNodes().finally(() => {
      refreshInFlight = null
    })
  }
  await refreshInFlight
}

export default async function middleware(request: Request): Promise<Response | undefined> {
  //ESPERO A TENER LISTA ANTES DE DECIDIR PARA NO DEJAR PASAR EL PRIMER REQUEST DE UN EXIT NODE.
  await ensureFreshTorList()

  // VERCEL SOBRESCRIBE X-FORWARDED-FOR CON EL IP PUBLICO REAL DEL CLIENTE.
  const forwardedFor: string = request.headers.get('x-forwarded-for') ?? ''
  const clientIp: string = normalizeClientIp(forwardedFor.split(',')[0] ?? '')

  if (clientIp && torExitNodes.has(clientIp)) {
    return new Response('Acceso denegado.', { status: 403 })
  }

  return undefined
}
