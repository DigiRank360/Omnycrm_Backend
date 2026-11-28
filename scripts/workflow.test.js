process.env.NODE_ENV = 'test'
const assert = require('node:assert/strict')
const { MongoMemoryReplSet } = require('mongodb-memory-server')
const mongoose = require('mongoose')
const axios = require('axios')
const connectDB = require('../src/config/db')
const app = require('../src/app')
const User = require('../src/models/User')
const env = require('../src/config/env')
const { QC_CHECKLIST } = require('../src/utils/constants')

async function main() {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
  let server
  try {
    await connectDB(mongo.getUri())
    await User.create({ name: 'Admin', email: 'admin@example.com', password: 'secret1', role: 'admin' })
    await User.create({ name: 'QC', email: 'qc@example.com', password: 'secret1', role: 'qc' })
    server = app.listen(0)
    const base = `http://127.0.0.1:${server.address().port}/api`
    async function call(method, path, body, token) {
      const response = await fetch(base + path, {
        method,
        headers: { ...(body && { 'Content-Type': 'application/json' }), ...(token && { Authorization: `Bearer ${token}` }) },
        body: body && JSON.stringify(body),
      })
      return { status: response.status, json: await response.json() }
    }
    async function login(email) {
      const result = await call('POST', '/auth/login', { email, password: 'secret1' })
      assert.equal(result.status, 200)
      return result.json.token
    }
    const admin = await login('admin@example.com')
    const qc = await login('qc@example.com')
    async function request(method, path, body, expected, token = admin) {
      const result = await call(method, `/workflow${path}`, body, token)
      assert.equal(result.status, expected, `${method} ${path}: ${JSON.stringify(result.json)}`)
      return result.json
    }
    const item = (await request('POST', '/items', {
      name: 'Laptop', sku: 'L1', serialized: true, purchasePrice: 100, salesPrice: 150,
    }, 201)).item
    const accessory = (await request('POST', '/items', {
      name: 'Mouse', sku: 'M1', serialized: false, purchasePrice: 10, salesPrice: 20,
    }, 201)).item
    const vendor = (await request('POST', '/vendors', { name: 'Vendor' }, 201)).vendor
    await request('POST', '/vendors', { name: 'Denied' }, 403, qc)
    await request('GET', '/items', null, 403, qc)
    await request('GET', '/units?status=Sold', null, 403, qc)
    const originalAxiosGet = axios.get
    env.vendorApiBaseUrl = 'https://vendor.example.test/api'
    env.vendorApiKey = 'test-vendor-key'
    let vendorApiCalls = 0
    axios.get = async (url, options) => {
      vendorApiCalls += 1
      assert.equal(url, 'https://vendor.example.test/api/integration/vendors')
      assert.equal(options.headers['x-api-key'], 'test-vendor-key')
      return { data: { success: true, data: [{
        _id: 'remote-vendor-1',
        companyName: 'External Vendor',
        contactName: 'Vendor Contact',
        mobile: '9876543210',
        email: 'vendor@example.test',
        businessType: 'Distributor',
        accountNumber: 'must-not-be-synced',
      }] } }
    }
    try {
      await request('POST', '/vendors/sync', {}, 403, qc)
      assert.equal(vendorApiCalls, 0, 'non-admin users cannot trigger vendor sync')
      const firstSync = await request('POST', '/vendors/sync', {}, 200)
      const secondSync = await request('POST', '/vendors/sync', {}, 200)
      assert.equal(firstSync.synced, 1)
      assert.equal(secondSync.synced, 1)
      assert.equal(firstSync.data[0]._id, secondSync.data[0]._id, 'sync updates the same vendor')
      assert.equal(firstSync.data[0].name, 'External Vendor')
      assert.equal(firstSync.data[0].contact, 'Vendor Contact | 9876543210 | vendor@example.test')
      assert.equal(firstSync.data[0].accountNumber, undefined, 'sensitive vendor fields are not imported')
      assert.equal(vendorApiCalls, 2)
    } finally {
      axios.get = originalAxiosGet
    }
    const order = (await request('POST', '/orders', {
      vendor: vendor._id, lines: [{ item: item._id, quantity: 3, purchasePrice: 100 }, { item: accessory._id, quantity: 2, purchasePrice: 10 }],
    }, 201)).order
    const receive = (line, quantity, serials) => ({
      order: order._id, line, quantity, serials, invoiceNumber: 'SUP-1', warehouse: 'Main',
    })
    await request('POST', '/receipts', receive(order.lines[0]._id, 2, ['SN1']), 400)
    await request('POST', '/receipts', receive(order.lines[1]._id, 2, ['SN1', 'SN2']), 400)
    await request('POST', '/receipts', receive(order.lines[0]._id, 3, ['SN1', 'SN2', 'SN3']), 201)
    await request('POST', '/receipts', receive(order.lines[0]._id, 1, ['SN4']), 409)
    await request('POST', '/receipts', receive(order.lines[1]._id, 2, []), 201)
    const anotherOrder = (await request('POST', '/orders', {
      vendor: vendor._id, lines: [{ item: item._id, quantity: 1, purchasePrice: 100 }],
    }, 201)).order
    const anotherReceipt = { order: anotherOrder._id, line: anotherOrder.lines[0]._id, quantity: 1, invoiceNumber: 'SUP-2', warehouse: 'Main' }
    await request('POST', '/receipts', { ...anotherReceipt, serials: ['SN1'] }, 409)
    const [receiveA, receiveB] = await Promise.all([
      call('POST', '/workflow/receipts', { ...anotherReceipt, serials: ['SN4'] }, admin),
      call('POST', '/workflow/receipts', { ...anotherReceipt, serials: ['SN5'] }, admin),
    ])
    assert.deepEqual([receiveA.status, receiveB.status].sort(), [201, 409], 'concurrent receipts cannot exceed PO quantity')
    const units = (await request('GET', '/units', null, 200, qc)).data
    assert.equal(units.length, 6, 'each serialized and nonserialized unit gets QC')
    assert.equal(units[0].item.purchasePrice, undefined)
    assert.equal(units[0].vendor, undefined)
    assert.equal(units[0].receipt.invoiceNumber, undefined)
    const laptops = units.filter((unit) => unit.item._id === item._id && ['SN1', 'SN2', 'SN3'].includes(unit.serial))
    const mice = units.filter((unit) => unit.item._id === accessory._id)
    assert.equal(mice.length, 2)
    const checks = QC_CHECKLIST.map(() => ({ result: 'pass', comment: '' }))
    const failChecks = checks.map((check, index) => index ? check : { result: 'fail', comment: 'Damaged' })
    await request('POST', `/units/${laptops[0]._id}/qc`, { checks: failChecks, decision: 'PASS' }, 400, qc)
    await request('POST', `/units/${laptops[0]._id}/qc`, { checks, serialBody: 'SN1-body', serialSoft: 'SN1-bios', decision: 'PASS' }, 200, qc)
    await request('POST', `/units/${laptops[0]._id}/qc`, { checks, decision: 'PASS' }, 409, qc)
    await request('POST', `/units/${laptops[1]._id}/qc`, { checks: failChecks, decision: 'REJECT' }, 200, qc)
    await request('POST', `/units/${laptops[1]._id}/action`, { action: 'l1-pass' }, 403, qc)
    await request('POST', `/units/${laptops[1]._id}/action`, { action: 'l1-pass' }, 200)
    await request('POST', `/units/${laptops[2]._id}/qc`, { checks: failChecks, decision: 'REJECT' }, 200, qc)
    await request('POST', `/units/${laptops[2]._id}/action`, { action: 'third-party', serviceVendor: vendor._id }, 409)
    await request('POST', `/units/${laptops[2]._id}/action`, { action: 'l1-fail' }, 200)
    await request('POST', `/units/${laptops[2]._id}/action`, { action: 'third-party' }, 400)
    await request('POST', `/units/${laptops[2]._id}/action`, { action: 'third-party', serviceVendor: vendor._id }, 200)
    await request('POST', `/units/${laptops[2]._id}/action`, { action: 'repair-received' }, 200)
    await request('POST', `/units/${laptops[2]._id}/qc`, { checks, decision: 'PASS' }, 200, qc)
    await request('POST', `/units/${mice[0]._id}/qc`, { checks: failChecks, decision: 'REJECT' }, 200, qc)
    await request('POST', `/units/${mice[0]._id}/action`, { action: 'l1-fail' }, 200)
    await request('POST', `/units/${mice[0]._id}/action`, { action: 'return-vendor' }, 200)
    await request('POST', `/units/${mice[1]._id}/qc`, { checks, decision: 'PASS' }, 200, qc)

    await request('POST', '/invoices', { customer: 'Buyer', lines: [{ unit: mice[0]._id, price: 20 }] }, 409)
    const invalid = await request('POST', '/invoices', { customer: 'Buyer', lines: [{ unit: laptops[0]._id, price: 150 }, { unit: mice[0]._id, price: 20 }] }, 409)
    assert.ok(invalid.message)
    const invoice = (await request('POST', '/invoices', { customer: 'Buyer', lines: [{ unit: laptops[0]._id, price: 150 }, { unit: mice[1]._id, price: 20 }] }, 201)).invoice
    assert.equal(invoice.total, 170)
    await request('POST', '/invoices', { customer: 'Other', lines: [{ unit: laptops[0]._id, price: 150 }] }, 409)
    const [saleA, saleB] = await Promise.all([
      call('POST', '/workflow/invoices', { customer: 'Buyer A', lines: [{ unit: laptops[1]._id, price: 0.1 }] }, admin),
      call('POST', '/workflow/invoices', { customer: 'Buyer B', lines: [{ unit: laptops[1]._id, price: 0.1 }] }, admin),
    ])
    assert.deepEqual([saleA.status, saleB.status].sort(), [201, 409], 'concurrent invoices cannot reserve the same unit')
    await request('POST', `/invoices/${invoice._id}/material-out`, null, 200)
    await request('POST', `/invoices/${invoice._id}/material-out`, null, 409)
    const finalUnits = (await request('GET', '/units', null, 200)).data
    assert.equal(finalUnits.find((unit) => unit._id === laptops[0]._id).status, 'Sold')
    assert.equal(finalUnits.find((unit) => unit._id === laptops[0]._id).serialSoft, 'SN1-bios')
    assert.equal(finalUnits.find((unit) => unit._id === mice[0]._id).status, 'Returned')
    assert.match(finalUnits.find((unit) => unit._id === mice[0]._id).history.find((entry) => entry.rtvNumber).rtvNumber, /^RTV-/)
    assert.equal(finalUnits.find((unit) => unit._id === laptops[2]._id).status, 'Ready for Sale')
    assert.equal(finalUnits.find((unit) => unit._id === laptops[2]._id).history.filter((entry) => entry.action.startsWith('QC ')).length, 2)
    assert.equal(finalUnits.find((unit) => unit._id === laptops[2]._id).history.find((entry) => entry.serviceVendor).serviceVendor.name, 'Vendor')
    console.log('All purchase-to-sale workflow checks passed')
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve))
    await mongoose.disconnect()
    await mongo.stop()
  }
}

main().catch((error) => { console.error('FAILED:', error); process.exitCode = 1 })
