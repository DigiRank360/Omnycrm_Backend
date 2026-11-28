const router = require('express').Router()
const mongoose = require('mongoose')
const { z } = require('zod')
const { protect } = require('../middleware/auth')
const { authorize } = require('../middleware/role')
const { validate } = require('../middleware/validate')
const ApiError = require('../utils/ApiError')
const Counter = require('../models/Counter')
const { Item, Vendor, Order, Receipt, Unit, Invoice } = require('../models/Workflow')
const { syncVendors } = require('../services/vendor.service')
const { ROLES, QC_CHECKLIST } = require('../utils/constants')
const { submitQcSchema } = require('../validators/qc.validator')

const text = z.string().trim().min(1)
const optionalText = z.string().trim().optional()
const id = text.refine((value) => mongoose.isValidObjectId(value), 'Invalid ID')
const money = z.number().finite().min(0).max(100000000).refine(
  (value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6,
  'Amount must have at most two decimal places',
)
const number = async (prefix) => `${prefix}-${new Date().getFullYear()}-${String(await Counter.next(`workflow-${prefix}-${new Date().getFullYear()}`)).padStart(5, '0')}`

async function transaction(fn) {
  const session = await mongoose.startSession()
  try {
    return await session.withTransaction(() => fn(session))
  } catch (error) {
    if (error.code === 20 && error.message.includes('Transaction numbers are only allowed')) {
      throw new ApiError(503, 'MongoDB replica set or Atlas is required for inventory transactions')
    }
    throw error
  } finally {
    await session.endSession()
  }
}

router.use(protect)

router.get('/items', authorize(ROLES.ADMIN), async (_req, res) => res.json({ success: true, data: await Item.find().sort({ name: 1 }) }))
router.get('/vendors', authorize(ROLES.ADMIN), async (_req, res) => res.json({ success: true, data: await Vendor.find().sort({ name: 1 }) }))
router.post('/vendors/sync', authorize(ROLES.ADMIN), async (_req, res) => {
  const data = await syncVendors()
  res.json({ success: true, synced: data.length, data })
})
router.get('/orders', authorize(ROLES.ADMIN), async (_req, res) => res.json({ success: true, data: await Order.find().populate('vendor').populate('lines.item').sort({ createdAt: -1 }) }))
router.get('/receipts', authorize(ROLES.ADMIN), async (_req, res) => res.json({ success: true, data: await Receipt.find().populate('vendor item order').sort({ createdAt: -1 }) }))
router.get('/units', async (req, res) => {
  const isQc = req.user.role === ROLES.QC
  if (isQc && req.query.status && req.query.status !== 'In QC') throw ApiError.forbidden()
  const filter = isQc ? { status: 'In QC' } : req.query.status ? { status: req.query.status } : {}
  let query = Unit.find(filter).sort({ createdAt: -1 })
  if (isQc) {
    query = query.select('item receipt serial status').populate('item', 'name sku serialized').populate('receipt', 'number')
  } else {
    query = query.populate('item receipt vendor').populate('history.serviceVendor', 'name')
  }
  const data = await query
  res.json({ success: true, data })
})
router.get('/invoices', authorize(ROLES.ADMIN), async (_req, res) => res.json({ success: true, data: await Invoice.find().populate('lines.item lines.unit').sort({ createdAt: -1 }) }))

router.post('/items', authorize(ROLES.ADMIN), validate(z.object({
  name: text, sku: text, model: optionalText, category: optionalText, brand: optionalText,
  warranty: optionalText, serialized: z.boolean(), purchasePrice: money, salesPrice: money,
})), async (req, res) => res.status(201).json({ success: true, item: await Item.create(req.body) }))

router.post('/vendors', authorize(ROLES.ADMIN), validate(z.object({
  name: text, contact: optionalText, paymentTerms: optionalText, returnTerms: optionalText, type: optionalText,
})), async (req, res) => res.status(201).json({ success: true, vendor: await Vendor.create(req.body) }))

router.post('/orders', authorize(ROLES.ADMIN), validate(z.object({
  vendor: id,
  lines: z.array(z.object({ item: id, quantity: z.number().int().min(1).max(1000), purchasePrice: money })).min(1).max(100),
})), async (req, res) => {
  const { vendor, lines } = req.body
  if (new Set(lines.map((line) => line.item)).size !== lines.length) throw ApiError.badRequest('Each item may appear only once in an order')
  if (!await Vendor.exists({ _id: vendor })) throw ApiError.notFound('Vendor not found')
  if (await Item.countDocuments({ _id: { $in: lines.map((line) => line.item) } }) !== lines.length) throw ApiError.badRequest('Item not found')
  const order = await Order.create({ number: await number('PO'), vendor, lines, createdBy: req.user._id })
  res.status(201).json({ success: true, order })
})

router.post('/receipts', authorize(ROLES.ADMIN), validate(z.object({
  order: id, line: id, invoiceNumber: text, warehouse: text,
  quantity: z.number().int().min(1).max(1000),
  serials: z.array(text).max(1000).default([]),
})), async (req, res) => {
  const receiptNumber = await number('GRN')
  const receipt = await transaction(async (session) => {
    const order = await Order.findById(req.body.order).session(session)
    if (!order) throw ApiError.notFound('Purchase order not found')
    const line = order.lines.id(req.body.line)
    if (!line) throw ApiError.notFound('Purchase order line not found')
    const item = await Item.findById(line.item).session(session)
    if (!item) throw ApiError.notFound('Item not found')
    const { quantity, serials } = req.body
    if (line.received + quantity > line.quantity) throw ApiError.conflict('Receipt exceeds the remaining order quantity')
    if (item.serialized && (serials.length !== quantity || new Set(serials).size !== quantity)) {
      throw ApiError.badRequest('A unique serial number is required for every unit')
    }
    if (!item.serialized && serials.length) throw ApiError.badRequest('Non-serialized items cannot have serial numbers')
    line.received += quantity
    await order.save({ session })
    const [created] = await Receipt.create([{
      number: receiptNumber, order: order._id, vendor: order.vendor, item: item._id,
      invoiceNumber: req.body.invoiceNumber, warehouse: req.body.warehouse, quantity, createdBy: req.user._id,
    }], { session })
    await Unit.insertMany(Array.from({ length: quantity }, (_, index) => ({
      receipt: created._id, order: order._id, vendor: order.vendor, item: item._id,
      ...(item.serialized ? { serial: serials[index] } : {}),
      status: 'In QC', history: [{ action: 'Received', by: req.user._id }],
    })), { session })
    return created
  })
  res.status(201).json({ success: true, receipt })
})

router.post('/units/:id/qc', validate(submitQcSchema), async (req, res) => {
  const status = req.body.decision === 'PASS' ? 'Ready for Sale' : 'L1 Repair'
  const unit = await Unit.findOneAndUpdate(
    { _id: req.params.id, status: 'In QC' },
    { $set: { status, serialBody: req.body.serialBody || '', serialSoft: req.body.serialSoft || '' }, $push: { history: {
      action: `QC ${req.body.decision}`, note: req.body.summary, by: req.user._id,
      serialBody: req.body.serialBody, serialSoft: req.body.serialSoft,
      checks: req.body.checks.map((check, index) => ({ point: index + 1, ...check })),
    } } },
    { returnDocument: 'after', runValidators: true },
  )
  if (!unit) throw ApiError.conflict('Unit not found or not awaiting QC')
  res.json({ success: true, unit })
})

const transitions = {
  'l1-pass': { from: 'L1 Repair', to: 'Ready for Sale', action: 'L1 repair passed' },
  'l1-fail': { from: 'L1 Repair', to: 'L1 Failed', action: 'L1 repair failed' },
  'return-vendor': { from: 'L1 Failed', to: 'Returned', action: 'Returned to vendor' },
  'third-party': { from: 'L1 Failed', to: 'Third Party Repair', action: 'Sent to third party repair' },
  'repair-received': { from: 'Third Party Repair', to: 'In QC', action: 'Received from third party repair' },
}
router.post('/units/:id/action', authorize(ROLES.ADMIN), validate(z.object({
  action: z.enum(Object.keys(transitions)), note: optionalText, serviceVendor: id.optional(),
})), async (req, res) => {
  const transition = transitions[req.body.action]
  if (req.body.action === 'third-party') {
    if (!req.body.serviceVendor) throw ApiError.badRequest('Select a service vendor')
    if (!await Vendor.exists({ _id: req.body.serviceVendor })) throw ApiError.notFound('Service vendor not found')
  } else if (req.body.serviceVendor) {
    throw ApiError.badRequest('Service vendor is only valid for third party repair')
  }
  const rtvNumber = req.body.action === 'return-vendor' ? await number('RTV') : undefined
  const unit = await Unit.findOneAndUpdate(
    { _id: req.params.id, status: transition.from },
    { $set: { status: transition.to }, $push: { history: { action: transition.action, note: req.body.note, rtvNumber, serviceVendor: req.body.serviceVendor, by: req.user._id } } },
    { returnDocument: 'after', runValidators: true },
  )
  if (!unit) throw ApiError.conflict('Unit not found or action not allowed in its current state')
  res.json({ success: true, unit })
})

router.post('/invoices', authorize(ROLES.ADMIN), validate(z.object({
  customer: text,
  lines: z.array(z.object({ unit: id, price: money })).min(1).max(1000),
})), async (req, res) => {
  const { customer, lines } = req.body
  if (new Set(lines.map((line) => line.unit)).size !== lines.length) throw ApiError.badRequest('A unit may only be invoiced once')
  const invoiceNumber = await number('INV')
  const invoice = await transaction(async (session) => {
    const invoiceId = new mongoose.Types.ObjectId()
    const invoiceLines = []
    for (const line of lines) {
      const unit = await Unit.findOneAndUpdate(
        { _id: line.unit, status: 'Ready for Sale' },
        { $set: { status: 'Reserved', invoice: invoiceId }, $push: { history: { action: `Reserved for ${invoiceNumber}`, by: req.user._id } } },
        { session, returnDocument: 'after', runValidators: true },
      )
      if (!unit) throw ApiError.conflict('One or more units are not available for sale')
      invoiceLines.push({ unit: unit._id, item: unit.item, price: line.price })
    }
    const [created] = await Invoice.create([{
      _id: invoiceId, number: invoiceNumber, customer, lines: invoiceLines,
      total: lines.reduce((sum, line) => sum + Math.round(line.price * 100), 0) / 100, createdBy: req.user._id,
    }], { session })
    return created
  })
  res.status(201).json({ success: true, invoice })
})

router.post('/invoices/:id/material-out', authorize(ROLES.ADMIN), async (req, res) => {
  const invoice = await transaction(async (session) => {
    const found = await Invoice.findOneAndUpdate(
      { _id: req.params.id, status: 'Reserved' },
      { $set: { status: 'Sold', materialOutBy: req.user._id, materialOutAt: new Date() } },
      { session, returnDocument: 'after', runValidators: true },
    )
    if (!found) throw ApiError.conflict('Invoice not found or material already out')
    const result = await Unit.updateMany(
      { _id: { $in: found.lines.map((line) => line.unit) }, invoice: found._id, status: 'Reserved' },
      { $set: { status: 'Sold' }, $push: { history: { action: `Material out ${found.number}`, by: req.user._id } } },
      { session, runValidators: true },
    )
    if (result.modifiedCount !== found.lines.length) throw ApiError.conflict('Invoice stock is inconsistent')
    return found
  })
  res.json({ success: true, invoice })
})

router.get('/checklist', (_req, res) => res.json({ success: true, checklist: QC_CHECKLIST }))

module.exports = router
