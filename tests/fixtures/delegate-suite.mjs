// 演练用的测试套件：按参数打印 node --test 风格的汇总并以相应退出码结束。只给委托测试当被测命令。
const [total = '0', fail = '0', skipped = '0'] = process.argv.slice(2)
const t = Number(total); const f = Number(fail); const sk = Number(skipped)
console.log(`ℹ tests ${t}\nℹ suites 0\nℹ pass ${t - f - sk}\nℹ fail ${f}\nℹ cancelled 0\nℹ skipped ${sk}\nℹ todo 0`)
process.exit(f ? 1 : 0)