const mongoose = require('mongoose')

const { Schema } = mongoose
const ref = (model) => ({ type: Schema.Types.ObjectId, ref: model, required: true })

const itemSchema = new Schema({
  name: { type: String, required: true, trim: true },
  sku: { type: String, required: true, trim: true, unique: true },
  model: { type: String, trim: true },
  category: { type: String, trim: true },
  brand: { type: String, trim: true },
  warranty: { type: String, trim: true },
  serialized: { type: Boolean, required: true },
  purchasePrice: { type: Number, required: true, min: 0 },
  salesPrice: { type: Number, required: true, min: 0 },
}, { timestamps: true })

const vendorSchema = new Schema({
  externalId: { type: String, trim: true, unique: true, sparse: true, select: false },
  name: { type: String, required: true, trim: true },
  contact: { type: String, trim: true },
  paymentTerms: { type: String, trim: true },
  returnTerms: { type: String, trim: true },
  type: { type: String, trim: true },
}, { timestamps: true })

const orderSchema = new Schema({
  number: { type: String, required: true, unique: true },
  vendor: ref('WorkflowVendor'),
  lines: [{
    item: ref('WorkflowItem'),
    quantity: { type: Number, required: true, min: 1 },
    received: { type: Number, default: 0, min: 0 },
    purchasePrice: { type: Number, required: true, min: 0 },
  }],
  createdBy: ref('User'),
}, { timestamps: true, optimisticConcurrency: true })

const receiptSchema = new Schema({
  number: { type: String, required: true, unique: true },
  order: ref('WorkflowOrder'),
  vendor: ref('WorkflowVendor'),
  invoiceNumber: { type: String, required: true, trim: true },
  warehouse: { type: String, required: true, trim: true },
  item: ref('WorkflowItem'),
  quantity: { type: Number, required: true, min: 1 },
  createdBy: ref('User'),
}, { timestamps: true })

const unitSchema = new Schema({
  receipt: ref('WorkflowReceipt'),
  order: ref('WorkflowOrder'),
  vendor: ref('WorkflowVendor'),
  item: ref('WorkflowItem'),
  serial: { type: String, trim: true },
  serialBody: { type: String, trim: true },
  serialSoft: { type: String, trim: true },
  status: {
    type: String,
    enum: ['In QC', 'L1 Repair', 'L1 Failed', 'Third Party Repair', 'Ready for Sale', 'Reserved', 'Sold', 'Returned'],
    required: true,
    index: true,
  },
  invoice: { type: Schema.Types.ObjectId, ref: 'WorkflowInvoice' },
  history: [{
    action: { type: String, required: true },
    note: { type: String, trim: true },
    rtvNumber: String,
    serialBody: String,
    serialSoft: String,
    serviceVendor: { type: Schema.Types.ObjectId, ref: 'WorkflowVendor' },
    checks: [{ point: Number, result: String, comment: String }],
    by: ref('User'),
    at: { type: Date, default: Date.now },
  }],
}, { timestamps: true })
unitSchema.index({ serial: 1 }, { unique: true, partialFilterExpression: { serial: { $type: 'string' } } })

const invoiceSchema = new Schema({
  number: { type: String, required: true, unique: true },
  customer: { type: String, required: true, trim: true },
  lines: [{
    unit: ref('WorkflowUnit'),
    item: ref('WorkflowItem'),
    price: { type: Number, required: true, min: 0 },
  }],
  total: { type: Number, required: true, min: 0 },
  status: { type: String, enum: ['Reserved', 'Sold'], default: 'Reserved' },
  createdBy: ref('User'),
  materialOutBy: { type: Schema.Types.ObjectId, ref: 'User' },
  materialOutAt: Date,
}, { timestamps: true })

module.exports = {
  Item: mongoose.model('WorkflowItem', itemSchema),
  Vendor: mongoose.model('WorkflowVendor', vendorSchema),
  Order: mongoose.model('WorkflowOrder', orderSchema),
  Receipt: mongoose.model('WorkflowReceipt', receiptSchema),
  Unit: mongoose.model('WorkflowUnit', unitSchema),
  Invoice: mongoose.model('WorkflowInvoice', invoiceSchema),
}
