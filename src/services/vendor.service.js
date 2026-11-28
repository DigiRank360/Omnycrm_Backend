const axios = require('axios')
const env = require('../config/env')
const ApiError = require('../utils/ApiError')
const { Vendor } = require('../models/Workflow')

function extractVendors(response) {
  if (Array.isArray(response)) return response
  if (!response || typeof response !== 'object' || response.success === false) return null
  if (Array.isArray(response.vendors)) return response.vendors
  if (Array.isArray(response.data)) return response.data
  if (response.data && Array.isArray(response.data.vendors)) return response.data.vendors
  return null
}

function mapVendor(vendor) {
  if (!vendor || typeof vendor !== 'object' || Array.isArray(vendor)) {
    throw new ApiError(502, 'Vendor API returned an invalid vendor record')
  }
  const externalId = vendor._id || vendor.id
  const name = typeof vendor.companyName === 'string' ? vendor.companyName.trim() : ''
  if (!externalId || !name) {
    throw new ApiError(502, 'Vendor API record is missing its ID or company name')
  }

  const contact = [vendor.contactName, vendor.mobile, vendor.email]
    .filter((value) => typeof value === 'string' && value.trim())
    .map((value) => value.trim())
    .join(' | ')

  return {
    externalId: String(externalId),
    name,
    contact,
    type: typeof vendor.businessType === 'string' ? vendor.businessType.trim() : '',
  }
}

exports.syncVendors = async () => {
  if (!env.vendorApiBaseUrl || !env.vendorApiKey) {
    throw new ApiError(503, 'Vendor API is not configured')
  }

  const url = `${env.vendorApiBaseUrl.replace(/\/+$/, '')}/integration/vendors`
  let response
  try {
    response = await axios.get(url, {
      headers: { 'x-api-key': env.vendorApiKey },
      timeout: 10000,
    })
  } catch (error) {
    const status = error.response?.status
    throw new ApiError(502, status ? `Vendor API request failed with status ${status}` : 'Unable to reach vendor API')
  }

  const vendors = extractVendors(response.data)
  if (!vendors) throw new ApiError(502, 'Vendor API returned an unsupported response format')

  const mapped = vendors.map(mapVendor)
  const externalIds = mapped.map((vendor) => vendor.externalId)
  if (new Set(externalIds).size !== externalIds.length) {
    throw new ApiError(502, 'Vendor API returned duplicate vendor IDs')
  }

  if (!mapped.length) return []

  await Vendor.bulkWrite(mapped.map((vendor) => ({
    updateOne: {
      filter: { externalId: vendor.externalId },
      update: { $set: vendor },
      upsert: true,
    },
  })))

  return Vendor.find({ externalId: { $in: externalIds } }).sort({ name: 1 })
}
