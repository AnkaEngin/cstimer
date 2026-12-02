'use strict';

const { app } = require('@azure/functions');
const { handleData } = require('../sync');

app.http('data', {
	methods: ['GET', 'POST'],
	authLevel: 'anonymous',
	route: 'data',
	handler: handleData
});
