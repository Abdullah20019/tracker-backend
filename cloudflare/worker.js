const carriers = {
  tcs: ['TCS', /^\d{12,13}$/],
  pakpost: ['Pakistan Post', /^[A-Z0-9]{5,24}$/],
  daewoo: ['Daewoo FastEx', /^\d{8,12}$/],
  leopards: ['Leopards', /^[A-Z0-9]{6,24}$/],
  postex: ['PostEx', /^\d{10,18}$/],
  mp: ['M&P', /^\d{10,18}$/],
  blueex: ['BlueEX', /^(?:CP\d{12}|\d{10})$/],
  trax: ['Trax', /^\d{6,24}$/],
}

async function send(url, body, headers = {}) {
  if (body && !(body instanceof URLSearchParams)) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(body)
  }
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET', body, headers, signal: AbortSignal.timeout(12000),
  })
  if (!response.ok && !(response.status === 400 && url.includes('daewoo.net.pk'))) throw Error('HTTP ' + response.status)
  return response
}

async function session(url) {
  const r = await send(url)
  const cookie = r.headers.getAll('Set-Cookie').map(x => x.split(';')[0]).join('; ')
  const token = (await r.text()).match(/_token['"]?\s*:\s*['"]([^'"]+)/)?.[1]
  return { token, headers: { cookie, Referer: url, 'X-Requested-With': 'XMLHttpRequest' } }
}

async function lookup(id, n, webTrack) {
  const event = (status, timestamp, location, details) => ({ status, timestamp, location, details })
  if (id === 'tcs') {
    const r = await send('https://www.tcsexpress.com/apibridge', {
      body: { url: 'trackapinew', type: 'GET', headers: {}, payload: {}, param: 'consignee=' + n },
    }, { Origin: 'https://www.tcsexpress.com', Referer: 'https://www.tcsexpress.com/track/' + n })
    const data = (await r.json()).responseData
    if (!data) throw Error()
    const d = data.deliveryinfo?.[0], s = data.shipmentinfo?.[0]
    if (s?.consignmentno && String(s.consignmentno) !== n) return { events: [] }
    return { status: d?.status, location: d?.station, timestamp: d?.datetime,
      shipmentDetails: { origin: s?.origin, destination: s?.destination, bookingDate: s?.bookingdate },
      events: (data.checkpoints || []).map(x => event(x.status, x.datetime, x.recievedby)) }
  }
  if (id === 'postex') {
    const r = await send('https://postex.pk/api/tracking-order', { trackingNumber: n })
    const data = (await r.json()).dist
    return { events: (data?.transactionStatusHistory || []).map(x => event(x.transactionStatusMessage, x.modifiedDatetime)) }
  }
  if (id === 'daewoo') {
    const r = await send('https://careconnectapi.daewoo.net.pk:4432/api/Tracking/tracking',
      { searchId: Number(n), webTrack: Number(webTrack) })
    const payload = await r.json()
    if (payload.success !== true) return { events: [] }
    const data = payload.data
    const shipment = data.shipmentDetails
    const events = (data.trackingTimeline || []).map(x =>
      event(x.typeName || x.status, x.dateTime, x.source_ccp_name || x.source_terminal_initial))
    events.sort((a,b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
    return { status: shipment?.status_name, events,
      shipmentDetails: { origin: shipment?.stn, destination: shipment?.dtn, bookingDate: shipment?.booking_datetime } }
  }
  if (id === 'trax') {
    const { token, headers } = await session('https://sonic.pk/tracking')
    if (!token) throw Error()
    const r = await send('https://sonic.pk/tracking/track', new URLSearchParams({ tracking_numbers: n, _token: token }), headers)
    const data = (await r.json()).shipments
    const shipment = data?.[n] || Object.values(data || {}).find(x => String(x.tracking_number) === n)
    return { events: (shipment?.tracking_history || []).map(x => event(x.status, x.date_time, x.location, x.details || x.remarks)) }
  }
  let response, selector, fields
  if (id === 'leopards') {
    const base = 'https://pk.leopardscourier.com'
    const { token, headers } = await session(base + '/tracking')
    const query = new URLSearchParams({ cn_number: n })
    if (token) query.set('_token', token)
    const init = await send(base + '/shipment_tracking-new?' + query, undefined, headers)
    response = init
    if (init.headers.get('Content-Type')?.includes('application/json')) {
      const state = await init.json()
      if (!state.success) return { events: [] }
      const cookies = init.headers.getAll('Set-Cookie')
      if (cookies.length) headers.cookie = cookies.map(x => x.split(';')[0]).join('; ')
      response = await send(base + '/shipment_tracking_view', undefined, headers)
    }
    selector = '.tracking-item'
    fields = { status: '.tracking-content', timestamp: '.tracking-date' }
  } else if (id === 'mp') {
    response = await send('https://www.mulphilog.com/tracking/' + n)
    selector = '.order-track-step'
    fields = { status: '.order-track-text-stat.status', timestamp: '.order-track-text-sub', location: '.order-track-text-stat.location' }
  } else if (id === 'blueex') {
    response = await send('https://www.blue-ex.com/assets/config/tracking/trackall.php',
      new URLSearchParams({ 'tracking_numbers[]': n, type: 'blueex' }))
    selector = '.trackingInformation .trackingResult li.active'
    fields = { status: '' }
  } else {
    response = await send('https://ep.gov.pk/emtts/EPTrack_Live.aspx?ArticleIDz=' + n)
    selector = '#TrackDetailDiv tr'
    fields = { cells: 'td' }
  }
  const rows = []
  const parser = new HTMLRewriter().on(selector, { element() { rows.push({}) } })
  for (const [key, child] of Object.entries(fields)) {
    parser.on(child ? selector + ' ' + child : selector, {
      element() { if (key === 'cells') (rows.at(-1).cells ??= []).push('') },
      text({ text }) {
        const row = rows.at(-1)
        if (key === 'cells') row.cells[row.cells.length - 1] += text
        else row[key] = (row[key] || '') + text
      },
    })
  }
  const html = await parser.transform(response).text()
  if (/No tracking record found with the provided consignment number/i.test(html)) return { events: [] }
  if (/<title[^>]*>[^<]*(captcha|just a moment)|cf-chl-widget/i.test(html) && !rows.length) throw Error()
  if (id === 'pakpost') {
    let date
    const events = []
    for (const row of rows) {
      const cells = row.cells?.map(x => x.trim()) || []
      if (cells.length === 1 && /\d{4}/.test(cells[0])) date = cells[0]
      const i = cells.findIndex(x => /\d+:\d+\s*[AP]M/i.test(x))
      if (date && i >= 0) events.push(event(cells[i+2] || cells[i+1], date + ' ' + cells[i], cells[i+1]))
    }
    return { events: events.sort((a,b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)) }
  }
  if (id === 'blueex') rows.reverse()
  return { events: rows }
}

async function track(courier, value, webTrack) {
  const n = typeof value === 'string' ? value.trim().toUpperCase() : ''
  let id = courier === 'callcourier' ? 'postex' : courier
  if (!id) id = /^(UMS|RGL|PAR|COD|EMS|VPL|VPP)/.test(n) ? 'pakpost' : /^CP\d{12}$/.test(n) ? 'blueex' : /^\d{12,13}$/.test(n) ? 'tcs' :
    /^[A-Z]{2}\d{9}[A-Z]{2}$/.test(n) ? 'pakpost' : /^\d{8,12}$/.test(n) ? 'daewoo' : 'leopards'
  const result = { courier: carriers[id]?.[0] || 'Unknown', trackingNumber: n, success: false, events: [], progressSteps: [], cached: false }
  if (!Object.hasOwn(carriers, id) || !carriers[id][1].test(n)) return { ...result, error: 'Invalid courier or tracking number.' }
  try {
    if (id === 'daewoo' && (!/^\d{1,15}$/.test(String(webTrack)) || !Number(webTrack))) {
      return { ...result, error: 'Enter the Web Track ID printed on your Daewoo receipt.' }
    }
    const data = await lookup(id, n, webTrack)
    const events = data.events.filter(x => x.status?.trim())
    const latest = events[0]
    const status = data.status || latest?.status
    if (!status) return { ...result, error: 'No tracking details returned by the courier.' }
    return { ...result, ...data, events, status, success: true,
      timestamp: data.timestamp || latest?.timestamp, location: data.location || latest?.location }
  } catch {
    return { ...result, error: 'Courier service temporarily unavailable. Please try again later.' }
  }
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname
    const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })
    if (path === '/health') return json({ status: 'ok' })
    if (path === '/couriers') return json(Object.entries(carriers).map(([id,[name]]) => ({
      id, name, enabled: true, supportsBulk: true, strategyPriority: ['http'],
    })))
    if (!['/track','/bulk-track'].includes(path) || request.method !== 'POST') return json({detail:'Unknown route'},404)
    const limiter = path === '/bulk-track' ? env.BULK : env.SINGLE
    const key = request.headers.get('X-Client-IP') || 'unknown'
    if (!(await limiter.limit({ key })).success) return json({detail:'Too many requests.'},429)
    const input = await request.json().catch(() => null)
    const bulk = path === '/bulk-track'
    const numbers = bulk ? input?.trackingNumbers : [input?.trackingNumber]
    if (!Array.isArray(numbers) || !numbers.length || numbers.length > 20 ||
        numbers.some(n => typeof n !== 'string' || n.length > 64 || n.length < 5) ||
        (input.courier != null && typeof input.courier !== 'string')) return json({detail:'Invalid tracking request.'},400)
    const results = []
    for (let i = 0; i < numbers.length; i += 4) {
      results.push(...await Promise.all(numbers.slice(i,i+4).map(n => track(input.autoDetect ? null : input.courier,n,input.webTrack))))
    }
    return json(bulk ? results : results[0])
  },
}
