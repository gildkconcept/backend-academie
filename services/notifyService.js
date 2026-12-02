// services/notifyService.js — notifications internes (cloche) + push, pour des groupes
const supabase = require('../config/supabase');
const Notification = require('../models/Notification');

async function superadminIds() {
  const { data, error } = await supabase.from('users').select('id').eq('role', 'superadmin');
  if (error) throw error;
  return (data || []).map((u) => u.id);
}

async function notifyUsers(userIds, { title, message, type = 'announcement', link = null }) {
  const ids = [...new Set(userIds.filter(Boolean))];
  if (!ids.length) return 0;
  await Notification.createMany(ids.map((user_id) => ({ user_id, title, message, type, link })));
  return ids.length;
}

async function notifySuperadmins(payload) {
  return notifyUsers(await superadminIds(), payload);
}

module.exports = { notifyUsers, notifySuperadmins, superadminIds };
