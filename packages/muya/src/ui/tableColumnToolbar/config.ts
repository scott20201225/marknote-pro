import alignCenterIcon from '../../assets/icons/align_center/2.png';
import alignLeftIcon from '../../assets/icons/align_left/2.png';
import alignRightIcon from '../../assets/icons/align_right/2.png';
import removeColumnIcon from '../../assets/icons/table_column/table-column-remove.png';

function svgIcon(body: string) {
    return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(`
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none">
            <g stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
                ${body}
            </g>
        </svg>
    `)}`;
}

const moveColumnLeftIcon = svgIcon(`
    <path d="M13 8H3" />
    <path d="M6.75 4.25 3 8l3.75 3.75" />
`);

const moveColumnRightIcon = svgIcon(`
    <path d="M3 8h10" />
    <path d="M9.25 4.25 13 8l-3.75 3.75" />
`);

const moveColumnFirstIcon = svgIcon(`
    <path d="M2.75 3.5v9" />
    <path d="M13.5 8H5.25" />
    <path d="M8.25 4.75 5 8l3.25 3.25" />
`);

const moveColumnLastIcon = svgIcon(`
    <path d="M13.25 3.5v9" />
    <path d="M2.5 8h8.25" />
    <path d="M7.75 4.75 11 8l-3.25 3.25" />
`);

const icons = [
    {
        type: 'left',
        tooltip: 'Align Left',
        icon: alignLeftIcon,
    },
    {
        type: 'center',
        tooltip: 'Align Center',
        icon: alignCenterIcon,
    },
    {
        type: 'right',
        tooltip: 'Align Right',
        icon: alignRightIcon,
    },
    {
        dividerBefore: true,
        type: 'move left',
        tooltip: 'Move Column Left',
        icon: moveColumnLeftIcon,
    },
    {
        type: 'move right',
        tooltip: 'Move Column Right',
        icon: moveColumnRightIcon,
    },
    {
        type: 'move first',
        tooltip: 'Move Column to First',
        icon: moveColumnFirstIcon,
    },
    {
        type: 'move last',
        tooltip: 'Move Column to Last',
        icon: moveColumnLastIcon,
    },
    {
        dividerBefore: true,
        type: 'remove',
        tooltip: 'Remove Column',
        icon: removeColumnIcon,
    },
];

export type TableColumnToolIcon = typeof icons[number];

export default icons;
