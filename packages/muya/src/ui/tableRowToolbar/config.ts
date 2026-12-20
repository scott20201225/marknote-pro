function svgIcon(body: string) {
    return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(`
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none">
            <g stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
                ${body}
            </g>
        </svg>
    `)}`;
}

const moveRowUpIcon = svgIcon(`
    <path d="M8 13V3" />
    <path d="M4.25 6.75 8 3l3.75 3.75" />
`);

const moveRowDownIcon = svgIcon(`
    <path d="M8 3v10" />
    <path d="M4.25 9.25 8 13l3.75-3.75" />
`);

const moveRowTopIcon = svgIcon(`
    <path d="M3.5 2.75h9" />
    <path d="M8 13.5V5.25" />
    <path d="M4.75 8.25 8 5l3.25 3.25" />
`);

const moveRowBottomIcon = svgIcon(`
    <path d="M3.5 13.25h9" />
    <path d="M8 2.5v8.25" />
    <path d="M4.75 7.75 8 11l3.25-3.25" />
`);

const removeRowIcon = svgIcon(`
    <path d="M3 2.5h10v11H3z" />
    <path d="M5 5.5h6" />
    <path d="M5 8.75h6" />
    <path d="M4.75 12.25h6.5" />
    <path d="M11.5 11.25 14 13.75" />
    <path d="M14 11.25 11.5 13.75" />
`);

const actions = [
    {
        type: 'move-row-up',
        tooltip: 'Move Row Up',
        icon: moveRowUpIcon,
    },
    {
        type: 'move-row-down',
        tooltip: 'Move Row Down',
        icon: moveRowDownIcon,
    },
    {
        type: 'move-row-top',
        tooltip: 'Move Row to Top',
        icon: moveRowTopIcon,
    },
    {
        type: 'move-row-bottom',
        tooltip: 'Move Row to Bottom',
        icon: moveRowBottomIcon,
    },
    {
        type: 'remove-row',
        tooltip: 'Remove Row',
        icon: removeRowIcon,
    },
] as const;

export type TableRowToolAction = typeof actions[number];

export default actions;
