import type { Expression } from 'mongoose';

export const isLateSubmission: Expression.Eq = { $eq: ['$isLate', true] };
